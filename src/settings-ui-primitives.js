"use strict";

(function initSettingsUiPrimitives(root) {
  function create(deps = {}) {
    const {
      state,
      selectPickerApi,
      COLLAPSED_GROUPS_STORAGE_KEY,
      readGeneralSwitchRaw,
      readGeneralSwitchVisual,
      t,
      showToast,
    } = deps;

    const settingsButtonStates = new WeakMap();
    let nextSettingsSwitchId = 1;

    function buildSwitch(config = {}) {
      const element = config.element || document.createElement("button");
      const visualElement = config.visualElement || element;
      const isButton = String(element.tagName || "").toLowerCase() === "button";
      if (isButton) element.type = "button";
      element.setAttribute("role", "switch");
      visualElement.classList.add("switch");
      for (const name of String(config.className || "")
        .split(/\s+/)
        .filter(Boolean)) {
        visualElement.classList.add(name);
      }

      let checked = config.checked === true;
      let disabled = config.disabled === true;
      let pending = config.pending === true;
      let disposed = false;
      let onToggle = typeof config.onToggle === "function" ? config.onToggle : null;
      const enabledTabIndex = Number.isInteger(config.tabIndex) ? config.tabIndex : 0;
      const stopPropagation = config.stopPropagation === true;

      function syncAccessibleName(patch) {
        if (Object.hasOwn(patch, "ariaLabel")) {
          const value = patch.ariaLabel == null ? "" : String(patch.ariaLabel);
          if (value) element.setAttribute("aria-label", value);
          else element.removeAttribute("aria-label");
        }
        if (Object.hasOwn(patch, "ariaLabelledBy")) {
          const value = patch.ariaLabelledBy == null ? "" : String(patch.ariaLabelledBy);
          if (value) element.setAttribute("aria-labelledby", value);
          else element.removeAttribute("aria-labelledby");
        }
        if (Object.hasOwn(patch, "ariaDescribedBy")) {
          const value = patch.ariaDescribedBy == null ? "" : String(patch.ariaDescribedBy);
          if (value) element.setAttribute("aria-describedby", value);
          else element.removeAttribute("aria-describedby");
        }
      }

      function syncState() {
        visualElement.classList.toggle("on", checked);
        visualElement.classList.toggle("pending", pending);
        visualElement.classList.toggle("disabled", disabled);
        element.setAttribute("aria-checked", checked ? "true" : "false");
        element.setAttribute("aria-disabled", disabled ? "true" : "false");
        element.setAttribute("aria-busy", pending ? "true" : "false");
        element.tabIndex = disabled ? -1 : enabledTabIndex;
        element.setAttribute("tabindex", String(element.tabIndex));
        if (isButton) element.disabled = disabled;
      }

      function requestToggle(event) {
        if (stopPropagation && event && typeof event.stopPropagation === "function") {
          event.stopPropagation();
        }
        if (disposed || disabled || pending || typeof onToggle !== "function") return;
        onToggle({ checked, nextChecked: !checked, event, control });
      }

      function onClick(event) {
        requestToggle(event);
      }

      function onKeyDown(event) {
        if (!event || (event.key !== " " && event.key !== "Enter")) return;
        if (typeof event.preventDefault === "function") event.preventDefault();
        requestToggle(event);
      }

      const control = {
        element,
        visualElement,
        getChecked: () => checked,
        setState(patch = {}) {
          if (disposed) return control;
          if (Object.hasOwn(patch, "checked")) checked = patch.checked === true;
          if (Object.hasOwn(patch, "disabled")) disabled = patch.disabled === true;
          if (Object.hasOwn(patch, "pending")) pending = patch.pending === true;
          syncAccessibleName(patch);
          syncState();
          return control;
        },
        setOnToggle(handler) {
          onToggle = typeof handler === "function" ? handler : null;
          return control;
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          onToggle = null;
          element.removeEventListener("click", onClick);
          element.removeEventListener("keydown", onKeyDown);
        },
      };

      syncAccessibleName(config);
      if (!element.getAttribute("aria-label") && !element.getAttribute("aria-labelledby")) {
        throw new TypeError("buildSwitch requires ariaLabel or ariaLabelledBy");
      }
      syncState();
      element.addEventListener("click", onClick);
      element.addEventListener("keydown", onKeyDown);
      return registerMountedDisposable(control);
    }

    function attachOptimisticSwitch(
      control,
      { getCommittedVisual, getTransientState, setTransientState, clearTransientState, invoke }
    ) {
      control.setOnToggle(() => {
        const currentVisual = getCommittedVisual();
        const nextVisual = !currentVisual;
        const seq = state.nextTransientUiSeq++;
        setTransientState({ visualOn: nextVisual, pending: true, seq });
        control.setState({ checked: nextVisual, pending: true });
        Promise.resolve()
          .then(invoke)
          .then((result) => {
            const current = getTransientState();
            if (!current || current.seq !== seq) return;
            if (!result || result.status !== "ok" || result.noop) {
              clearTransientState(seq);
              control.setState({ checked: getCommittedVisual(), pending: false });
              if (result && (result.noop || result.cancelled)) return;
              const msg = (result && result.message) || "unknown error";
              showToast(t("toastSaveFailed") + msg, { error: true });
              return;
            }
            clearTransientState(seq);
            control.setState({ checked: nextVisual, pending: false });
          })
          .catch((err) => {
            const current = getTransientState();
            if (!current || current.seq !== seq) return;
            clearTransientState(seq);
            control.setState({ checked: getCommittedVisual(), pending: false });
            showToast(t("toastSaveFailed") + (err && err.message), { error: true });
          });
      });
      return control;
    }

    function buildSection(title, rows) {
      const section = document.createElement("section");
      section.className = "section";
      if (title) {
        const heading = document.createElement("h2");
        heading.className = "section-title";
        heading.textContent = title;
        section.appendChild(heading);
      }
      const wrap = document.createElement("div");
      wrap.className = "section-rows";
      for (const row of rows) wrap.appendChild(row);
      section.appendChild(wrap);
      return section;
    }

    function resolveButtonLabel(config = {}) {
      if (Object.hasOwn(config, "label")) {
        return config.label == null ? "" : String(config.label);
      }
      return config.labelKey ? t(String(config.labelKey)) : "";
    }

    function isDomNode(value) {
      if (!value || typeof value !== "object") return false;
      const NodeCtor = typeof globalThis !== "undefined" ? globalThis.Node : null;
      if (typeof NodeCtor === "function") return value instanceof NodeCtor;
      return typeof value.tagName === "string" && typeof value.appendChild === "function";
    }

    function applyButtonState(button, buttonState) {
      buttonState.labelElement.textContent = buttonState.label;
      button.disabled = buttonState.disabled || buttonState.pending;
      button.classList.toggle("pending", buttonState.pending);
      button.setAttribute("aria-busy", buttonState.pending ? "true" : "false");
      if (typeof buttonState.ariaPressed === "boolean") {
        button.setAttribute("aria-pressed", buttonState.ariaPressed ? "true" : "false");
      } else {
        button.removeAttribute("aria-pressed");
      }
    }

    // Shared Settings button primitive. Feature tabs keep ownership of commands,
    // confirmation, persistence and rollback while this layer owns structure and
    // presentation state. Updating the label never replaces an optional icon.
    function setButtonState(button, patch = {}) {
      if (!button || typeof button !== "object") return button;
      const current = settingsButtonStates.get(button);
      if (!current) {
        throw new TypeError("setButtonState requires a button built by buildButton");
      }
      const next = { ...current };
      if (Object.hasOwn(patch, "label") || Object.hasOwn(patch, "labelKey")) {
        next.label = resolveButtonLabel(patch);
      }
      if (Object.hasOwn(patch, "disabled")) {
        next.disabled = patch.disabled === true;
      }
      if (Object.hasOwn(patch, "pending")) {
        next.pending = patch.pending === true;
      }
      if (Object.hasOwn(patch, "ariaPressed")) {
        next.ariaPressed = typeof patch.ariaPressed === "boolean" ? patch.ariaPressed : null;
      }
      settingsButtonStates.set(button, next);
      applyButtonState(button, next);
      return button;
    }

    function buildButton(config = {}) {
      const button = document.createElement("button");
      const tone = ["neutral", "accent", "danger", "quiet"].includes(config.tone)
        ? config.tone
        : "neutral";
      const size = ["compact", "regular", "large"].includes(config.size) ? config.size : "regular";
      button.type = config.type || "button";
      button.className = [
        "soft-btn",
        "settings-button",
        `settings-button-${size}`,
        tone === "neutral" ? "" : tone,
        config.className || "",
      ]
        .filter(Boolean)
        .join(" ");

      if (config.icon != null) {
        if (!isDomNode(config.icon)) {
          throw new TypeError("buildButton icon must be a DOM Node");
        }
        const iconElement = document.createElement("span");
        iconElement.className = "settings-button-icon";
        iconElement.setAttribute("aria-hidden", "true");
        iconElement.appendChild(config.icon);
        button.appendChild(iconElement);
      }
      const labelElement = document.createElement("span");
      labelElement.className = "settings-button-label";
      button.appendChild(labelElement);
      const buttonState = {
        labelElement,
        label: resolveButtonLabel(config),
        disabled: config.disabled === true,
        pending: config.pending === true,
        ariaPressed: typeof config.ariaPressed === "boolean" ? config.ariaPressed : null,
      };
      settingsButtonStates.set(button, buttonState);
      if (config.ariaLabel) button.setAttribute("aria-label", String(config.ariaLabel));
      if (config.title) button.title = String(config.title);
      if (typeof config.onClick === "function") button.addEventListener("click", config.onClick);
      applyButtonState(button, buttonState);
      return button;
    }

    let nextSettingsDomId = 1;
    function createSettingsDomId(suffix) {
      const id = nextSettingsDomId++;
      return `settings-${suffix}-${id}`;
    }

    function resolveCanonicalOrAlias(config, canonicalKey, aliasKey) {
      if (Object.hasOwn(config, canonicalKey)) {
        return config[canonicalKey];
      }
      if (Object.hasOwn(config, aliasKey)) {
        return config[aliasKey];
      }
      return undefined;
    }

    // Shared layout primitive for ordinary Settings rows. It deliberately owns
    // only structure and accessible relationships; feature tabs still own the
    // contents placed into the text and control slots.
    // ── Shared hover tooltip ───────────────────────────────────────────────────
    // Native `title` tooltips are painted by the OS and clash with the rounded
    // Settings surface, so disclosure hints use one shared in-page tooltip that
    // settings.css styles. The node is created lazily on first hover and never
    // takes pointer events, so it cannot swallow the mouseleave that hides it.
    let settingsTooltip = null;
    let settingsTooltipAnchor = null;
    let settingsTooltipListenersBound = false;

    function ensureSettingsTooltip() {
      if (settingsTooltip) return settingsTooltip;
      if (typeof document === "undefined" || typeof document.createElement !== "function")
        return null;
      const host = document.body || document.documentElement;
      if (!host || typeof host.appendChild !== "function") return null;
      const tooltip = document.createElement("div");
      tooltip.className = "settings-tooltip";
      tooltip.setAttribute("role", "tooltip");
      tooltip.setAttribute("aria-hidden", "true");
      host.appendChild(tooltip);
      settingsTooltip = tooltip;
      return tooltip;
    }

    function settingsViewportSize() {
      const view = typeof window === "undefined" ? null : window;
      const docEl = document && document.documentElement ? document.documentElement : null;
      const width = (view && Number(view.innerWidth)) || (docEl && Number(docEl.clientWidth)) || 0;
      const height =
        (view && Number(view.innerHeight)) || (docEl && Number(docEl.clientHeight)) || 0;
      return { width, height };
    }

    // Settings text zoom is a root CSS zoom (src/text-scale.js), not a zoom
    // factor. Two consequences matter here: getBoundingClientRect and innerWidth
    // report post-zoom (visual) pixels, while offsetWidth/offsetHeight and the
    // left/top a fixed child renders at are unzoomed CSS pixels. Mixing the two
    // spaces puts the hint far from its icon at any scale but 100%.
    function settingsTextZoom() {
      const asZoom = (value) => {
        const numeric = Number.parseFloat(value);
        return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
      };
      const docEl = document && document.documentElement ? document.documentElement : null;
      if (docEl && typeof getComputedStyle === "function") {
        const style = getComputedStyle(docEl);
        if (style) {
          const zoom = asZoom(style.zoom);
          if (zoom) return zoom;
          const custom = asZoom(
            style.getPropertyValue && style.getPropertyValue("--clawd-text-zoom")
          );
          if (custom) return custom;
        }
      }
      return 1;
    }

    function positionSettingsTooltip() {
      const tooltip = settingsTooltip;
      const anchor = settingsTooltipAnchor;
      if (!tooltip || !anchor || typeof anchor.getBoundingClientRect !== "function") return false;
      const rect = anchor.getBoundingClientRect();
      if (!rect || !Number.isFinite(rect.top)) return false;
      const zoom = settingsTextZoom();
      tooltip.style.left = "0px";
      tooltip.style.top = "0px";
      const width = (Number(tooltip.offsetWidth) || 0) * zoom;
      const height = (Number(tooltip.offsetHeight) || 0) * zoom;
      const viewport = settingsViewportSize();
      if (!width || !height || !viewport.width || !viewport.height) return false;
      const edge = 8 * zoom;
      const gap = 8 * zoom;
      let left = rect.left + rect.width / 2 - width / 2;
      left = Math.max(edge, Math.min(left, viewport.width - width - edge));
      let top = rect.top - height - gap;
      if (top < edge) top = rect.bottom + gap;
      if (top + height > viewport.height - edge) {
        top = Math.max(edge, viewport.height - height - edge);
      }
      tooltip.style.left = `${left / zoom}px`;
      tooltip.style.top = `${top / zoom}px`;
      return true;
    }

    function hideSettingsTooltip() {
      settingsTooltipAnchor = null;
      if (!settingsTooltip) return;
      settingsTooltip.classList.remove("visible");
      settingsTooltip.setAttribute("aria-hidden", "true");
    }

    function bindSettingsTooltipDismiss() {
      if (settingsTooltipListenersBound) return;
      settingsTooltipListenersBound = true;
      const view = typeof window === "undefined" ? null : window;
      if (view && typeof view.addEventListener === "function") {
        // Capture covers the settings scroller and any nested scroller: a hint
        // anchored in the old viewport is stale as soon as anything scrolls.
        view.addEventListener("scroll", hideSettingsTooltip, true);
        view.addEventListener("resize", hideSettingsTooltip, true);
        view.addEventListener("blur", hideSettingsTooltip);
      }
      if (document && typeof document.addEventListener === "function") {
        document.addEventListener(
          "keydown",
          (event) => {
            if (event && event.key === "Escape") hideSettingsTooltip();
          },
          true
        );
      }
    }

    function showSettingsTooltip(anchor, text) {
      const content = text == null ? "" : String(text).trim();
      if (!anchor || !content) return;
      const tooltip = ensureSettingsTooltip();
      if (!tooltip) return;
      settingsTooltipAnchor = anchor;
      tooltip.textContent = content;
      tooltip.classList.add("visible");
      tooltip.setAttribute("aria-hidden", "false");
      bindSettingsTooltipDismiss();
      positionSettingsTooltip();
    }

    function populateDescriptionDisclosureIcon(toggle) {
      toggle.textContent = "i";
      const createSvgElement =
        typeof document.createElementNS === "function"
          ? (tagName) => document.createElementNS("http://www.w3.org/2000/svg", tagName)
          : (tagName) => document.createElement(tagName);
      const svg = createSvgElement("svg");
      svg.setAttribute("viewBox", "0 0 14 14");
      svg.setAttribute("aria-hidden", "true");
      svg.setAttribute("focusable", "false");
      const ring = createSvgElement("circle");
      ring.setAttribute("cx", "7");
      ring.setAttribute("cy", "7");
      ring.setAttribute("r", "6");
      const dot = createSvgElement("circle");
      dot.setAttribute("class", "row-desc-toggle-dot");
      dot.setAttribute("cx", "7");
      dot.setAttribute("cy", "4.35");
      dot.setAttribute("r", "0.85");
      const stem = createSvgElement("path");
      stem.setAttribute("d", "M7 6.55v3.3");
      svg.appendChild(ring);
      svg.appendChild(dot);
      svg.appendChild(stem);
      toggle.appendChild(svg);
    }

    // Folds a row's description behind a small (i) toggle. `includeExtra` also
    // collapses .row-desc-extra notes under the same toggle (off by default, so
    // existing callers keep their always-visible extra line).
    function attachDescriptionDisclosure(row, { includeExtra = false } = {}) {
      const text = row.querySelector(".row-text");
      if (!text) return row;
      const label = text.querySelector(".row-label");
      if (!label) return row;
      let desc = null;
      for (const candidate of text.querySelectorAll(".row-desc")) {
        if (!candidate.classList.contains("row-desc-extra")) {
          desc = candidate;
          break;
        }
      }
      if (!desc) return row;
      if (!desc.id) desc.id = createSettingsDomId("row-desc");
      desc.classList.add("row-desc-collapsed");
      const extras = includeExtra
        ? Array.from(text.querySelectorAll(".row-desc-extra")).filter(
            (candidate) => candidate !== desc
          )
        : [];
      for (const extra of extras) {
        if (!extra.id) extra.id = createSettingsDomId("row-desc");
        extra.classList.add("row-desc-collapsed");
      }
      const labelText = String(label.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      const rawBaseToggleLabel = t("rowDescToggle");
      const baseToggleLabel =
        rawBaseToggleLabel && rawBaseToggleLabel !== "rowDescToggle"
          ? rawBaseToggleLabel
          : "Details";
      const scopedTemplate = labelText ? t("rowDescToggleFor") : "";
      const toggleLabel =
        labelText &&
        scopedTemplate &&
        scopedTemplate !== "rowDescToggleFor" &&
        scopedTemplate.includes("{label}")
          ? scopedTemplate.replace("{label}", () => labelText)
          : labelText
            ? `${labelText} — ${baseToggleLabel}`
            : baseToggleLabel;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "row-desc-toggle a11y-target-hit";
      populateDescriptionDisclosureIcon(toggle);
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-controls", [desc.id, ...extras.map((extra) => extra.id)].join(" "));
      toggle.setAttribute("aria-label", toggleLabel);
      // The hint only adds information while the description is folded away;
      // once it is expanded the same text is already on screen.
      const showHint = () => {
        if (!desc.classList.contains("row-desc-collapsed")) return;
        showSettingsTooltip(toggle, desc.textContent);
      };
      toggle.addEventListener("mouseenter", showHint);
      toggle.addEventListener("focus", showHint);
      toggle.addEventListener("mouseleave", hideSettingsTooltip);
      toggle.addEventListener("blur", hideSettingsTooltip);
      toggle.addEventListener("click", (ev) => {
        ev.stopPropagation();
        hideSettingsTooltip();
        const collapsed = desc.classList.toggle("row-desc-collapsed");
        for (const extra of extras) extra.classList.toggle("row-desc-collapsed", collapsed);
        toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
        if (collapsed) {
          toggle.removeAttribute("aria-describedby");
        } else {
          toggle.setAttribute("aria-describedby", desc.id);
        }
      });
      label.appendChild(toggle);
      return row;
    }

    // Small dot + one-line status used by card headers. It deliberately owns no
    // probing and no mounted slot: channel cards fully repaint when status changes.
    function buildStatusLine({ tone = "off", text = "" } = {}) {
      const element = document.createElement("div");
      element.className = "settings-status";
      const dot = document.createElement("span");
      dot.className = "settings-status-dot";
      const textElement = document.createElement("span");
      textElement.className = "settings-status-text";
      textElement.textContent = text == null ? "" : String(text);
      element.appendChild(dot);
      element.appendChild(textElement);
      const tones = new Set(["ok", "warn", "off", "bad"]);
      let currentTone = tones.has(tone) ? tone : "off";
      function applyTone(nextTone) {
        element.classList.remove("ok", "warn", "off", "bad");
        element.classList.add(nextTone);
      }
      applyTone(currentTone);
      const control = {
        element,
        setStatus({ tone: nextTone = currentTone, text: nextText = "" } = {}) {
          currentTone = tones.has(nextTone) ? nextTone : "off";
          applyTone(currentTone);
          textElement.textContent = nextText == null ? "" : String(nextText);
          return control;
        },
      };
      return control;
    }

    // One labelled column inside a card body. Empty groups are dropped so no
    // header renders without rows.
    function buildDetailGroup(label, rows) {
      if (!rows || rows.length === 0) return null;
      const group = document.createElement("div");
      group.className = "settings-detail-group";
      const labelElement = document.createElement("div");
      labelElement.className = "settings-detail-group-label";
      labelElement.textContent = label == null ? "" : String(label);
      const body = document.createElement("div");
      body.className = "settings-detail-group-rows";
      for (const row of rows) body.appendChild(row);
      group.appendChild(labelElement);
      group.appendChild(body);
      return group;
    }

    function buildSettingRow(config = {}) {
      const element = document.createElement("div");
      element.className = ["row", config.className || ""].filter(Boolean).join(" ");

      const textElement = document.createElement("div");
      textElement.className = "row-text";
      const labelElement = document.createElement("span");
      labelElement.className = "row-label";
      labelElement.id = createSettingsDomId("row-label");
      labelElement.textContent =
        config.label != null ? String(config.label) : config.labelKey ? t(config.labelKey) : "";
      textElement.appendChild(labelElement);

      let descriptionElement = null;
      const description =
        config.description != null
          ? String(config.description)
          : config.descriptionKey
            ? t(config.descriptionKey)
            : "";
      if (description) {
        descriptionElement = document.createElement("span");
        descriptionElement.className = "row-desc";
        descriptionElement.id = createSettingsDomId("row-description");
        descriptionElement.textContent = description;
        textElement.appendChild(descriptionElement);
      }

      const controlElement = document.createElement("div");
      controlElement.className = ["row-control", config.controlClassName || ""]
        .filter(Boolean)
        .join(" ");
      element.appendChild(textElement);
      element.appendChild(controlElement);
      return { element, textElement, labelElement, descriptionElement, controlElement };
    }

    function buildFormField(config = {}) {
      const supportedTypes = new Set(["text", "password", "number", "search"]);
      const type = config.type || "text";
      if (!supportedTypes.has(type))
        throw new Error(`Unsupported Settings form field type: ${type}`);
      const ariaLabel = config.ariaLabel != null ? String(config.ariaLabel) : "";
      const ariaLabelledBy = resolveCanonicalOrAlias(config, "ariaLabelledBy", "labelledBy");
      if (!ariaLabel && !ariaLabelledBy) {
        throw new Error("Settings form fields require ariaLabel or ariaLabelledBy");
      }
      const ariaDescribedBy = resolveCanonicalOrAlias(config, "ariaDescribedBy", "describedBy");

      const element = document.createElement("input");
      const size = config.size === "compact" ? "compact" : "regular";
      element.type = type;
      element.className = [
        "settings-form-field",
        "settings-text-input",
        `settings-text-input-${size}`,
        config.className || "",
      ]
        .filter(Boolean)
        .join(" ");
      if (config.placeholder != null) element.placeholder = String(config.placeholder);
      if (config.autocomplete != null) element.autocomplete = String(config.autocomplete);
      if (config.spellcheck != null) element.spellcheck = config.spellcheck === true;
      if (config.inputMode != null) element.inputMode = String(config.inputMode);
      if (config.maxLength != null) element.maxLength = Number(config.maxLength);
      if (config.pattern != null) element.pattern = String(config.pattern);
      for (const key of ["min", "max", "step"]) {
        if (config[key] != null) element[key] = String(config[key]);
      }

      const validationElement = document.createElement("span");
      validationElement.id = createSettingsDomId("field-validation");
      validationElement.className = "settings-form-field-validation";
      validationElement.hidden = true;
      document.body.appendChild(validationElement);

      let disposed = false;
      const listeners = [];
      const fieldState = {
        disabled: false,
        pending: false,
        invalid: false,
        ariaLabel,
        ariaLabelledBy: ariaLabelledBy ? String(ariaLabelledBy) : "",
        ariaDescribedBy: ariaDescribedBy == null ? "" : String(ariaDescribedBy),
        validationMessage: "",
      };

      function addListener(typeName, listener) {
        if (typeof listener !== "function") return;
        element.addEventListener(typeName, listener);
        listeners.push([typeName, listener]);
      }

      function syncAccessibleDescription() {
        const ids = String(fieldState.ariaDescribedBy || "")
          .split(/\s+/)
          .filter(Boolean);
        if (fieldState.validationMessage) ids.push(validationElement.id);
        const describedBy = [...new Set(ids)].join(" ");
        if (describedBy) element.setAttribute("aria-describedby", describedBy);
        else element.removeAttribute("aria-describedby");
      }

      const control = {
        element,
        validationElement,
        getValue() {
          return element.value;
        },
        setState(patch = {}) {
          if (disposed) return control;
          if (Object.hasOwn(patch, "value")) {
            const nextValue = patch.value == null ? "" : String(patch.value);
            if (element.value !== nextValue) element.value = nextValue;
          }
          for (const key of ["disabled", "pending", "invalid"]) {
            if (Object.hasOwn(patch, key)) fieldState[key] = patch[key] === true;
          }
          for (const key of [
            "ariaLabel",
            "ariaLabelledBy",
            "ariaDescribedBy",
            "validationMessage",
          ]) {
            if (Object.hasOwn(patch, key)) {
              fieldState[key] = patch[key] == null ? "" : String(patch[key]);
            }
          }
          element.disabled = fieldState.disabled;
          element.classList.toggle("disabled", fieldState.disabled);
          element.classList.toggle("pending", fieldState.pending);
          element.classList.toggle("invalid", fieldState.invalid);
          element.setAttribute("aria-disabled", fieldState.disabled ? "true" : "false");
          element.setAttribute("aria-busy", fieldState.pending ? "true" : "false");
          element.setAttribute("aria-invalid", fieldState.invalid ? "true" : "false");
          if (fieldState.ariaLabel) element.setAttribute("aria-label", fieldState.ariaLabel);
          else element.removeAttribute("aria-label");
          if (fieldState.ariaLabelledBy)
            element.setAttribute("aria-labelledby", fieldState.ariaLabelledBy);
          else element.removeAttribute("aria-labelledby");
          validationElement.textContent = fieldState.validationMessage;
          validationElement.hidden = !fieldState.validationMessage;
          syncAccessibleDescription();
          return control;
        },
        focus() {
          if (!disposed) element.focus();
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          for (const [typeName, listener] of listeners)
            element.removeEventListener(typeName, listener);
          listeners.length = 0;
          validationElement.remove();
          state.mountedControls.formFields.delete(control);
        },
      };

      const callbackFor = (name) => (event) => {
        if (!disposed && typeof config[name] === "function") {
          config[name]({ value: element.value, event, control });
        }
      };
      addListener("input", callbackFor("onInput"));
      addListener("change", callbackFor("onChange"));
      addListener("focus", callbackFor("onFocus"));
      addListener("blur", callbackFor("onBlur"));
      addListener("click", (event) => {
        if (config.stopPropagation === true) event.stopPropagation();
      });
      addListener("keydown", (event) => {
        if (config.stopPropagation === true) event.stopPropagation();
        if (typeof config.onKeyDown === "function") {
          config.onKeyDown({ value: element.value, event, control });
        }
      });

      element._settingsFormFieldControl = control;
      control.setState({
        value: config.value,
        disabled: config.disabled,
        pending: config.pending,
        invalid: config.invalid,
        ariaLabel,
        ariaLabelledBy,
        ariaDescribedBy,
        validationMessage: config.validationMessage,
      });
      state.mountedControls.formFields.add(control);
      return control;
    }

    function buildSlider(config = {}) {
      const ariaLabel = config.ariaLabel != null ? String(config.ariaLabel) : "";
      const ariaLabelledBy = resolveCanonicalOrAlias(config, "ariaLabelledBy", "labelledBy");
      if (!ariaLabel && !ariaLabelledBy) {
        throw new Error("Settings sliders require ariaLabel or ariaLabelledBy");
      }
      const ariaDescribedBy = resolveCanonicalOrAlias(config, "ariaDescribedBy", "describedBy");

      const element = document.createElement("input");
      element.type = "range";
      if (config.className) element.className = String(config.className);

      let sliderMin = config.min != null ? Number(config.min) : 0;
      let sliderMax = config.max != null ? Number(config.max) : 100;
      let sliderStep = config.step != null ? Number(config.step) : 1;
      const fillCssVar = config.fillCssVar ? String(config.fillCssVar) : "";
      const formatFillPct =
        typeof config.formatFillPct === "function" ? config.formatFillPct : null;
      let formatValueText =
        typeof config.formatValueText === "function" ? config.formatValueText : null;

      function applyBounds({ min, max, step } = {}) {
        if (min != null && Number.isFinite(Number(min))) {
          sliderMin = Number(min);
          element.min = String(sliderMin);
          if (typeof element.setAttribute === "function") {
            element.setAttribute("min", String(sliderMin));
          }
        }
        if (max != null && Number.isFinite(Number(max))) {
          sliderMax = Number(max);
          element.max = String(sliderMax);
          if (typeof element.setAttribute === "function") {
            element.setAttribute("max", String(sliderMax));
          }
        }
        if (step != null && Number.isFinite(Number(step)) && Number(step) > 0) {
          sliderStep = Number(step);
          element.step = String(sliderStep);
          if (typeof element.setAttribute === "function") {
            element.setAttribute("step", String(sliderStep));
          }
        }
      }

      applyBounds({
        min: config.min != null ? config.min : sliderMin,
        max: config.max != null ? config.max : sliderMax,
        step: config.step != null ? config.step : sliderStep,
      });

      let disposed = false;
      const listeners = [];
      const sliderState = {
        disabled: false,
        ariaLabel,
        ariaLabelledBy: ariaLabelledBy ? String(ariaLabelledBy) : "",
        ariaDescribedBy: ariaDescribedBy == null ? "" : String(ariaDescribedBy),
        valueText: null,
      };

      function addListener(typeName, listener) {
        if (typeof listener !== "function") return;
        element.addEventListener(typeName, listener);
        listeners.push([typeName, listener]);
      }

      function syncAccessibleDescription() {
        const ids = String(sliderState.ariaDescribedBy || "")
          .split(/\s+/)
          .filter(Boolean);
        const describedBy = [...new Set(ids)].join(" ");
        if (describedBy) element.setAttribute("aria-describedby", describedBy);
        else element.removeAttribute("aria-describedby");
      }

      function syncFill() {
        if (!fillCssVar || !element.style || typeof element.style.setProperty !== "function")
          return;
        const numericValue = Number(element.value);
        let fillPct;
        if (formatFillPct) {
          fillPct = Number(formatFillPct(numericValue, { min: sliderMin, max: sliderMax }));
        } else {
          const span = sliderMax - sliderMin;
          const normalized =
            Number.isFinite(numericValue) && span > 0
              ? Math.max(0, Math.min(1, (numericValue - sliderMin) / span))
              : 0;
          fillPct = Math.round(normalized * 10000) / 100;
        }
        if (!Number.isFinite(fillPct)) fillPct = 0;
        element.style.setProperty(fillCssVar, `${fillPct}%`);
      }

      function syncValueText(explicitText) {
        if (explicitText !== undefined) {
          sliderState.valueText = explicitText == null ? null : String(explicitText);
        }
        let nextText = sliderState.valueText;
        if (nextText == null && formatValueText) {
          const numericValue = Number(element.value);
          const formatted = formatValueText(
            Number.isFinite(numericValue) ? numericValue : element.value,
            { min: sliderMin, max: sliderMax, step: sliderStep }
          );
          nextText = formatted == null ? "" : String(formatted);
        }
        if (nextText) element.setAttribute("aria-valuetext", nextText);
        else element.removeAttribute("aria-valuetext");
      }

      const control = {
        element,
        getValue() {
          return Number(element.value);
        },
        setValue(nextValue, options = {}) {
          if (disposed) return control;
          if (nextValue != null) {
            element.value = String(nextValue);
          }
          syncFill();
          if (Object.hasOwn(options, "valueText")) {
            syncValueText(options.valueText);
          } else {
            syncValueText(null);
          }
          return control;
        },
        setBounds(bounds = {}) {
          if (disposed) return control;
          applyBounds(bounds);
          syncFill();
          syncValueText();
          return control;
        },
        setState(patch = {}) {
          if (disposed) return control;
          if (
            Object.hasOwn(patch, "min") ||
            Object.hasOwn(patch, "max") ||
            Object.hasOwn(patch, "step")
          ) {
            applyBounds(patch);
          }
          if (Object.hasOwn(patch, "value") && patch.value != null) {
            element.value = String(patch.value);
          }
          if (Object.hasOwn(patch, "disabled")) {
            sliderState.disabled = patch.disabled === true;
            element.disabled = sliderState.disabled;
            element.setAttribute("aria-disabled", sliderState.disabled ? "true" : "false");
          }
          if (Object.hasOwn(patch, "tabIndex")) {
            element.tabIndex = patch.tabIndex;
          }
          if (Object.hasOwn(patch, "formatValueText")) {
            formatValueText =
              typeof patch.formatValueText === "function" ? patch.formatValueText : null;
          }
          for (const key of ["ariaLabel", "ariaLabelledBy", "ariaDescribedBy"]) {
            if (Object.hasOwn(patch, key)) {
              sliderState[key] = patch[key] == null ? "" : String(patch[key]);
            }
          }
          if (sliderState.ariaLabel) element.setAttribute("aria-label", sliderState.ariaLabel);
          else element.removeAttribute("aria-label");
          if (sliderState.ariaLabelledBy) {
            element.setAttribute("aria-labelledby", sliderState.ariaLabelledBy);
          } else {
            element.removeAttribute("aria-labelledby");
          }
          syncAccessibleDescription();
          syncFill();
          if (Object.hasOwn(patch, "valueText")) {
            syncValueText(patch.valueText);
          } else if (Object.hasOwn(patch, "value")) {
            syncValueText(null);
          } else {
            syncValueText();
          }
          return control;
        },
        focus(options) {
          if (!disposed && typeof element.focus === "function") element.focus(options);
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          for (const [typeName, listener] of listeners) {
            element.removeEventListener(typeName, listener);
          }
          listeners.length = 0;
          state.mountedControls.sliders.delete(control);
        },
      };

      addListener("input", (event) => {
        if (disposed) return;
        syncFill();
        syncValueText(null);
        if (typeof config.onInput === "function") {
          config.onInput({ value: Number(element.value), event, control });
        }
      });
      addListener("change", (event) => {
        if (disposed) return;
        syncFill();
        syncValueText(null);
        if (typeof config.onChange === "function") {
          config.onChange({ value: Number(element.value), event, control });
        }
      });
      addListener("focus", (event) => {
        if (!disposed && typeof config.onFocus === "function") {
          config.onFocus({ value: Number(element.value), event, control });
        }
      });
      addListener("blur", (event) => {
        if (!disposed && typeof config.onBlur === "function") {
          config.onBlur({ value: Number(element.value), event, control });
        }
      });

      const initialPatch = {
        ariaLabel,
        ariaLabelledBy,
        ariaDescribedBy,
      };
      if (Object.hasOwn(config, "value")) initialPatch.value = config.value;
      if (Object.hasOwn(config, "disabled")) {
        initialPatch.disabled = config.disabled === true;
      }
      if (Object.hasOwn(config, "tabIndex")) {
        initialPatch.tabIndex = config.tabIndex;
      }
      if (Object.hasOwn(config, "valueText")) {
        initialPatch.valueText = config.valueText;
      }
      control.setState(initialPatch);
      state.mountedControls.sliders.add(control);
      return control;
    }

    function buildSliderRow(config = {}) {
      const rowParts = buildSettingRow({
        label: config.label,
        labelKey: config.labelKey,
        description: config.description,
        descriptionKey: config.descriptionKey,
        className: config.className,
        controlClassName: config.controlClassName,
      });

      const baseDescribedByIds = [];
      if (rowParts.descriptionElement && rowParts.descriptionElement.id) {
        baseDescribedByIds.push(rowParts.descriptionElement.id);
      }
      if (config.ariaDescribedBy || config.describedBy) {
        const extra = String(config.ariaDescribedBy || config.describedBy)
          .split(/\s+/)
          .filter(Boolean);
        baseDescribedByIds.push(...extra);
      }

      const sliderControl = buildSlider({
        className: config.sliderClassName,
        min: config.min,
        max: config.max,
        step: config.step,
        value: config.value,
        disabled: config.disabled,
        tabIndex: config.tabIndex,
        fillCssVar: config.fillCssVar,
        formatFillPct: config.formatFillPct,
        formatValueText: config.formatValueText,
        ariaLabelledBy: rowParts.labelElement.id,
        ariaDescribedBy: baseDescribedByIds.join(" "),
        onInput: config.onInput,
        onChange: config.onChange,
        onFocus: config.onFocus,
        onBlur: config.onBlur,
      });
      rowParts.controlElement.appendChild(sliderControl.element);

      let readoutElement = null;
      const readoutConfig = config.readout || null;
      let readoutInteractive = false;
      let formatReadoutText = null;
      let formatReadoutAriaLabel = null;
      let staticReadoutAriaLabel = "";
      let readoutClickListener = null;

      if (readoutConfig) {
        readoutInteractive = readoutConfig.interactive === true;
        formatReadoutText =
          typeof readoutConfig.formatText === "function" ? readoutConfig.formatText : null;
        formatReadoutAriaLabel =
          typeof readoutConfig.formatAriaLabel === "function"
            ? readoutConfig.formatAriaLabel
            : null;
        staticReadoutAriaLabel =
          readoutConfig.ariaLabel != null ? String(readoutConfig.ariaLabel) : "";

        if (readoutInteractive) {
          if (!staticReadoutAriaLabel && !formatReadoutAriaLabel) {
            sliderControl.dispose();
            throw new Error(
              "Interactive slider readout buttons require ariaLabel or formatAriaLabel"
            );
          }
          readoutElement = document.createElement("button");
          readoutElement.type = "button";
          if (readoutConfig.title != null) readoutElement.title = String(readoutConfig.title);
          if (typeof readoutConfig.onClick === "function") {
            readoutClickListener = (event) => readoutConfig.onClick(event);
            readoutElement.addEventListener("click", readoutClickListener);
          }
        } else {
          readoutElement = document.createElement("span");
          readoutElement.setAttribute("aria-hidden", "true");
        }
        if (readoutConfig.className) readoutElement.className = String(readoutConfig.className);
        rowParts.controlElement.appendChild(readoutElement);
      }

      function syncReadout(value, options = {}) {
        if (!readoutElement) return;
        const text = Object.hasOwn(options, "readoutText")
          ? String(options.readoutText)
          : formatReadoutText
            ? String(formatReadoutText(value, options))
            : String(value);
        readoutElement.textContent = text;
        if (readoutInteractive) {
          const ariaLabel = Object.hasOwn(options, "readoutAriaLabel")
            ? String(options.readoutAriaLabel)
            : formatReadoutAriaLabel
              ? String(formatReadoutAriaLabel(value, { ...options, text }))
              : staticReadoutAriaLabel;
          if (ariaLabel) readoutElement.setAttribute("aria-label", ariaLabel);
        }
      }

      if (Object.hasOwn(config, "value") && config.value != null) {
        syncReadout(config.value);
      }

      const rowControl = {
        ...rowParts,
        slider: sliderControl,
        sliderElement: sliderControl.element,
        readoutElement,
        setValue(nextValue, options = {}) {
          sliderControl.setValue(nextValue, options);
          syncReadout(nextValue, options);
          return rowControl;
        },
        setBounds(bounds = {}) {
          sliderControl.setBounds(bounds);
          return rowControl;
        },
        setDisabled(disabled, { tabIndex } = {}) {
          const isDisabled = !!disabled;
          rowParts.controlElement.classList.toggle("disabled", isDisabled);
          const patch = { disabled: isDisabled };
          if (tabIndex !== undefined) patch.tabIndex = tabIndex;
          sliderControl.setState(patch);
          return rowControl;
        },
        setDescribedBy(extraIds = []) {
          const extraList = Array.isArray(extraIds)
            ? extraIds
            : String(extraIds || "")
                .split(/\s+/)
                .filter(Boolean);
          const ids = [...baseDescribedByIds, ...extraList].filter(Boolean);
          sliderControl.setState({ ariaDescribedBy: [...new Set(ids)].join(" ") });
          return rowControl;
        },
        setReadout(value, options = {}) {
          syncReadout(value, options);
          return rowControl;
        },
        dispose() {
          if (readoutElement && readoutClickListener) {
            readoutElement.removeEventListener("click", readoutClickListener);
            readoutClickListener = null;
          }
          sliderControl.dispose();
        },
      };
      return rowControl;
    }

    function setTextInputState(input, nextState = {}) {
      if (!input) return input;
      const previous = input._settingsTextInputState || {
        disabled: false,
        pending: false,
        invalid: false,
        lockWhilePending: true,
      };
      const inputState = { ...previous };
      for (const key of ["disabled", "pending", "invalid"]) {
        if (Object.hasOwn(nextState, key)) inputState[key] = nextState[key] === true;
      }
      if (Object.hasOwn(nextState, "lockWhilePending")) {
        inputState.lockWhilePending = nextState.lockWhilePending !== false;
      }
      input._settingsTextInputState = inputState;
      const control = input._settingsFormFieldControl;
      if (control && typeof control.setState === "function") {
        const patch = {
          disabled: inputState.disabled || (inputState.pending && inputState.lockWhilePending),
          pending: inputState.pending,
          invalid: inputState.invalid,
        };
        if (Object.hasOwn(nextState, "describedBy")) {
          patch.ariaDescribedBy = nextState.describedBy;
        }
        control.setState(patch);
      }
      return input;
    }

    function buildTextInput(config = {}) {
      const control = buildFormField({
        ...config,
        onInput: config.onInput ? ({ event }) => config.onInput(event) : null,
        onChange: config.onChange ? ({ event }) => config.onChange(event) : null,
        onFocus: config.onFocus ? ({ event }) => config.onFocus(event) : null,
        onBlur: config.onBlur ? ({ event }) => config.onBlur(event) : null,
        onKeyDown: ({ event }) => {
          if (typeof config.onKeyDown === "function") config.onKeyDown(event);
          if (
            event.key !== "Enter" ||
            typeof config.onEnter !== "function" ||
            event.isComposing === true ||
            event.keyCode === 229
          )
            return;
          event.preventDefault();
          config.onEnter(event, control.element);
        },
      });
      const input = control.element;
      const textState = {
        disabled: config.disabled,
        pending: config.pending,
        invalid: config.invalid,
        lockWhilePending: config.lockWhilePending,
      };
      if (Object.hasOwn(config, "ariaDescribedBy")) {
        textState.describedBy = config.ariaDescribedBy;
      } else if (Object.hasOwn(config, "describedBy")) {
        textState.describedBy = config.describedBy;
      }
      setTextInputState(input, textState);
      return input;
    }

    function buildSettingsSelect(config = {}) {
      const factory = selectPickerApi.createSettingsSelect || selectPickerApi.createLanguagePicker;
      if (typeof factory !== "function") {
        throw new Error("language-picker.js failed to load before settings-ui-core.js");
      }
      const className = ["settings-select", config.className || ""].filter(Boolean).join(" ");
      const control = factory({
        ...config,
        className,
        lockWhilePending: config.lockWhilePending !== false,
      });
      state.mountedControls.settingsSelects.add(control);
      return control;
    }

    // Selection controls own semantics and input; pages own rendering and commands.
    function buildTabs(config = {}) {
      if (!config.id || (!config.ariaLabel && !config.labelledBy)) {
        throw new TypeError("Tabs require a stable id and accessible name");
      }
      const options = config.options || [];
      const values = options.map((option) => String(option.value));
      if (new Set(values).size !== values.length) throw new TypeError("Duplicate tab value");
      let value = values.includes(String(config.value)) ? String(config.value) : values[0] || "";
      let focused = value;
      let disabled = config.disabled === true;
      let disposed = false;
      const vertical = config.orientation === "vertical";
      const element = document.createElement("div");
      element.className = config.className || "segmented settings-tabs";
      element.setAttribute("role", "tablist");
      element.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
      if (config.labelledBy) element.setAttribute("aria-labelledby", config.labelledBy);
      else element.setAttribute("aria-label", config.ariaLabel);
      const panels = new Map();
      const buttons = options.map((option, index) => {
        const key = values[index];
        const id = `${config.id}-${encodeURIComponent(key)}`;
        const button = document.createElement("button");
        button.type = "button";
        button.className = config.buttonClassName || "";
        button.id = `${id}-tab`;
        button.dataset.value = key;
        button.setAttribute("role", "tab");
        button.setAttribute("aria-controls", `${id}-panel`);
        button.setAttribute("data-settings-focus-key", `${id}-tab`);
        button.setAttribute("data-settings-choice-group", config.id);
        button.textContent = option.label;
        if (typeof config.renderLabel === "function") config.renderLabel(button, option);
        const panel = config.panels?.get(key) || document.createElement("div");
        panel.id = `${id}-panel`;
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", button.id);
        panel.tabIndex = 0;
        panels.set(key, panel);
        element.appendChild(button);
        return button;
      });
      const available = () =>
        buttons.filter((button, index) => !disabled && !options[index].disabled);
      function sync() {
        const enabled = available();
        if (!enabled.some((button) => button.dataset.value === focused)) {
          focused =
            (enabled.find((button) => button.dataset.value === value) || enabled[0])?.dataset
              .value || "";
        }
        buttons.forEach((button, index) => {
          const selected = button.dataset.value === value;
          button.disabled = disabled || options[index].disabled === true;
          button.classList.toggle("disabled", button.disabled);
          button.classList.toggle("active", selected);
          button.setAttribute("aria-selected", String(selected));
          button.tabIndex = !button.disabled && button.dataset.value === focused ? 0 : -1;
          panels.get(button.dataset.value).hidden = !selected;
        });
      }
      function focus(next = value) {
        if (disposed) return;
        const button =
          available().find((item) => item.dataset.value === String(next)) || available()[0];
        if (!button) return;
        focused = button.dataset.value;
        sync();
        button.focus({ preventScroll: true });
      }
      function activate(button) {
        if (disposed || button.disabled || button.dataset.value === value) return;
        const previous = value;
        if (typeof config.onBeforeChange === "function")
          config.onBeforeChange(button.dataset.value, previous);
        value = button.dataset.value;
        focused = value;
        sync();
        if (
          typeof config.onChange === "function" &&
          config.onChange(value) === false &&
          !disposed
        ) {
          value = previous;
          sync();
        }
      }
      function onClick(event) {
        if (config.stopPropagation === true) event.stopPropagation();
        if (disposed || event.currentTarget.disabled) return;
        focus(event.currentTarget.dataset.value);
        activate(event.currentTarget);
      }
      function onFocus(event) {
        focused = event.currentTarget.dataset.value;
        sync();
      }
      function onBlur(event) {
        if (buttons.includes(event.relatedTarget)) return;
        focused = value;
        sync();
      }
      function onKeyDown(event) {
        if (disposed || event.currentTarget.disabled) return;
        const enabled = available();
        const index = enabled.indexOf(event.currentTarget);
        let target;
        if (event.key === (vertical ? "ArrowDown" : "ArrowRight"))
          target = enabled[(index + 1) % enabled.length];
        else if (event.key === (vertical ? "ArrowUp" : "ArrowLeft"))
          target = enabled[(index - 1 + enabled.length) % enabled.length];
        else if (event.key === "Home") target = enabled[0];
        else if (event.key === "End") target = enabled[enabled.length - 1];
        else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (!event.repeat) activate(event.currentTarget);
          return;
        } else return;
        event.preventDefault();
        if (target) focus(target.dataset.value);
      }
      const listeners = { click: onClick, keydown: onKeyDown, focus: onFocus, blur: onBlur };
      for (const button of buttons) {
        for (const [event, listener] of Object.entries(listeners))
          button.addEventListener(event, listener);
      }
      sync();
      return {
        element,
        panels,
        getValue: () => value,
        setValue(next) {
          if (disposed || !values.includes(String(next))) return false;
          value = String(next);
          if (!buttons.includes(document.activeElement)) focused = value;
          sync();
          return true;
        },
        setDisabled(next) {
          if (!disposed) {
            disabled = next === true;
            sync();
          }
        },
        focus,
        dispose() {
          if (disposed) return;
          disposed = true;
          for (const button of buttons) {
            for (const [event, listener] of Object.entries(listeners))
              button.removeEventListener(event, listener);
          }
        },
      };
    }

    function buildSegmentedRadio(config = {}) {
      const options = Array.isArray(config.options)
        ? config.options.filter((option) => option && option.value != null)
        : [];
      const values = options.map((option) => String(option.value));
      let currentValue = values.includes(String(config.value))
        ? String(config.value)
        : values[0] || "";
      let disabled = config.disabled === true;
      let pending = config.pending === true;
      let inFlight = false;
      let operation = 0;
      let version = 0;
      let disposed = false;

      const element = document.createElement("div");
      element.className = ["segmented", "settings-segmented-radio", config.className || ""]
        .filter(Boolean)
        .join(" ");
      element.setAttribute("role", "radiogroup");
      if (config.labelledBy) element.setAttribute("aria-labelledby", config.labelledBy);
      else if (config.ariaLabel) element.setAttribute("aria-label", config.ariaLabel);
      else throw new TypeError("Segmented radio requires an accessible name");

      const buttons = options.map((option) => {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "radio");
        button.dataset.value = String(option.value);
        if (config.id) {
          button.setAttribute(
            "data-settings-focus-key",
            `${config.id}-${encodeURIComponent(option.value)}`
          );
          button.setAttribute("data-settings-choice-group", config.id);
        }
        if (option.dataset) Object.assign(button.dataset, option.dataset);

        const label = document.createElement("span");
        label.className = "settings-segmented-radio-label";
        label.textContent = option.label == null ? String(option.value) : String(option.label);
        button.appendChild(label);

        if (option.description) {
          const description = document.createElement("span");
          description.className = "settings-segmented-radio-description";
          description.textContent = String(option.description);
          button.appendChild(description);
        }
        element.appendChild(button);
        return button;
      });

      function syncVisualState() {
        const busy = pending || inFlight;
        element.classList.toggle("pending", busy);
        element.classList.toggle("disabled", disabled);
        element.setAttribute("aria-busy", busy ? "true" : "false");
        const entry =
          buttons.find(
            (button, index) => button.dataset.value === currentValue && !options[index].disabled
          ) || buttons.find((button, index) => !options[index].disabled);
        for (const [index, button] of buttons.entries()) {
          const selected = button.dataset.value === currentValue;
          button.classList.toggle("active", selected);
          button.setAttribute("aria-checked", selected ? "true" : "false");
          button.tabIndex = !disabled && button === entry ? 0 : -1;
          // Pending blocks activation without dropping keyboard focus.
          button.disabled = disabled || options[index].disabled === true;
          button.setAttribute("aria-disabled", String(button.disabled || busy));
        }
        if (typeof config.onValueSync === "function") config.onValueSync(currentValue, element);
      }

      function selectValue(nextValue) {
        const next = String(nextValue);
        if (
          disposed ||
          disabled ||
          pending ||
          inFlight ||
          !values.includes(next) ||
          options[values.indexOf(next)].disabled
        )
          return false;
        if (next === currentValue) return true;
        const previous = currentValue;
        const request = ++operation;
        const revision = version;
        const focusTarget = buttons.includes(document.activeElement)
          ? document.activeElement
          : null;
        currentValue = next;
        inFlight = true;
        syncVisualState();
        function finish(accepted) {
          if (disposed || request !== operation) return accepted;
          if (!accepted && version === revision) currentValue = previous;
          inFlight = false;
          syncVisualState();
          if (
            focusTarget &&
            focusTarget.isConnected !== false &&
            typeof focusTarget.focus === "function"
          ) {
            const active = document.activeElement;
            if (
              !active ||
              active === document.body ||
              active === focusTarget ||
              active.isConnected === false
            ) {
              try {
                focusTarget.focus({ preventScroll: true });
              } catch (_) {
                focusTarget.focus();
              }
            }
          }
          return accepted;
        }
        try {
          const result = typeof config.onChange === "function" ? config.onChange(next) : true;
          if (result && typeof result.then === "function") {
            return Promise.resolve(result).then(
              (value) => finish(value !== false),
              () => finish(false)
            );
          }
          return finish(result !== false);
        } catch (_) {
          return finish(false);
        }
      }

      function onClick(event) {
        // Opt-in only: a document-level click listener (e.g. the dropdown
        // picker's outside-click close) must still see ordinary choice clicks.
        if (config.stopPropagation === true) event.stopPropagation();
        const button = event && event.currentTarget;
        if (button) void selectValue(button.dataset.value);
      }

      function onKeyDown(event) {
        if (disposed || disabled || pending || inFlight || event.currentTarget.disabled) {
          // Suppress Space's deferred native click even if the save finishes
          // between keydown and keyup.
          if (event.key === " " || event.key === "Enter") event.preventDefault();
          return;
        }
        const enabled = buttons.filter((button) => !button.disabled);
        if (!enabled.length) return;
        const currentIndex = Math.max(0, enabled.indexOf(event.currentTarget));
        let nextIndex = currentIndex;
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          nextIndex = (currentIndex + 1) % enabled.length;
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          nextIndex = (currentIndex - 1 + enabled.length) % enabled.length;
        } else if (event.key === "Home") {
          nextIndex = 0;
        } else if (event.key === "End") {
          nextIndex = enabled.length - 1;
        } else if (event.key !== "Enter" && event.key !== " ") {
          return;
        }
        event.preventDefault();
        const target = enabled[nextIndex];
        if (target && typeof target.focus === "function") target.focus();
        void selectValue(target.dataset.value);
      }

      for (const button of buttons) {
        button.addEventListener("click", onClick);
        button.addEventListener("keydown", onKeyDown);
      }
      syncVisualState();

      const control = {
        element,
        getValue: () => currentValue,
        setValue(value) {
          const next = String(value);
          if (disposed || !values.includes(next)) return false;
          version++;
          currentValue = next;
          syncVisualState();
          return true;
        },
        setDisabled(value) {
          if (disposed) return;
          disabled = value === true;
          syncVisualState();
        },
        setPending(value) {
          if (disposed) return;
          pending = value === true;
          syncVisualState();
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          operation++;
          state.mountedControls.segmentedRadios.delete(control);
          for (const button of buttons) {
            button.removeEventListener("click", onClick);
            button.removeEventListener("keydown", onKeyDown);
          }
        },
      };
      state.mountedControls.segmentedRadios.add(control);
      return control;
    }

    function readCollapsedGroupState() {
      try {
        const raw = localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY);
        const parsed = JSON.parse(raw || "{}");
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch (_) {
        return {};
      }
    }

    function writeCollapsedGroupState(value) {
      try {
        localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify(value || {}));
      } catch (_) {}
    }

    function createDisclosureChevron(className) {
      const chevron = document.createElement("span");
      chevron.className = className;
      chevron.setAttribute("aria-hidden", "true");

      const createSvgElement =
        typeof document.createElementNS === "function"
          ? (tagName) => document.createElementNS("http://www.w3.org/2000/svg", tagName)
          : (tagName) => document.createElement(tagName);
      const svg = createSvgElement("svg");
      svg.setAttribute("viewBox", "0 0 20 20");
      svg.setAttribute("focusable", "false");
      const path = createSvgElement("path");
      path.setAttribute("d", "M8 5l5 5-5 5");
      svg.appendChild(path);
      chevron.appendChild(svg);
      return chevron;
    }

    let settingsDisclosureId = 0;

    function prefersReducedMotion() {
      return (
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      );
    }

    function scheduleSettingsTimeout(callback, delay) {
      if (typeof setTimeout === "function") return setTimeout(callback, delay);
      requestAnimationFrame(callback);
      return null;
    }

    function cancelSettingsTimeout(timer) {
      if (timer !== null && typeof clearTimeout === "function") clearTimeout(timer);
    }

    function getMountedDisposableScope(scope = "content") {
      const scopes = state.mountedControls.disposableScopes;
      if (!scopes.has(scope)) scopes.set(scope, new Set());
      return scopes.get(scope);
    }

    function registerMountedDisposable(disposable, { scope = "content" } = {}) {
      if (!disposable || typeof disposable.dispose !== "function") return disposable;
      getMountedDisposableScope(scope).add(disposable);
      return disposable;
    }

    function disposeMountedDisposable(disposable, { scope = null } = {}) {
      if (!disposable || typeof disposable.dispose !== "function") return;
      const scopes = state.mountedControls.disposableScopes;
      if (scope !== null) {
        const controls = scopes.get(scope);
        if (controls) {
          controls.delete(disposable);
          if (controls.size === 0) scopes.delete(scope);
        }
      } else {
        for (const [scopeName, controls] of scopes) {
          controls.delete(disposable);
          if (controls.size === 0) scopes.delete(scopeName);
        }
      }
      disposable.dispose();
    }

    function disposeMountedDisposables(scope = null) {
      const scopes = state.mountedControls.disposableScopes;
      const scopeNames = scope === null ? Array.from(scopes.keys()) : [scope];
      for (const scopeName of scopeNames) {
        const controls = scopes.get(scopeName);
        if (!controls) continue;
        scopes.delete(scopeName);
        for (const disposable of Array.from(controls)) disposable.dispose();
      }
    }

    function attachSettingsDisclosure({
      root: disclosureRoot,
      trigger,
      body,
      expanded = false,
      animate = true,
      onExpandedChange = null,
      preserveStateChange = null,
      syncTrigger = null,
    } = {}) {
      if (!disclosureRoot || !trigger || !body) {
        throw new TypeError("attachSettingsDisclosure requires root, trigger, and body");
      }
      const bodyInner = body.querySelector(".settings-disclosure-body-inner");
      if (!bodyInner) throw new TypeError("Settings disclosure body requires an inner wrapper");

      let isExpanded = !!expanded;
      let transitionTimer = null;
      let transitionState = null;
      let disposed = false;
      disclosureRoot.classList.add("settings-disclosure");
      trigger.classList.add("settings-disclosure-trigger");
      body.classList.add("settings-disclosure-body");

      const triggerTag = String(trigger.tagName || "").toUpperCase();
      if (triggerTag !== "BUTTON") {
        if (!trigger.getAttribute("role")) trigger.setAttribute("role", "button");
        if (!trigger.getAttribute("tabindex")) trigger.setAttribute("tabindex", "0");
      }
      if (!body.getAttribute("id")) {
        settingsDisclosureId += 1;
        body.setAttribute("id", `settings-disclosure-body-${settingsDisclosureId}`);
      }
      trigger.setAttribute("aria-controls", body.getAttribute("id"));

      function finishTransition() {
        cancelSettingsTimeout(transitionTimer);
        transitionTimer = null;
        transitionState = null;
        disclosureRoot.classList.remove("expanding", "collapsing");
        setBodyInteractivity(isExpanded);
      }

      function setBodyInteractivity(nextExpanded, isTransitioning = false) {
        body.setAttribute("aria-hidden", nextExpanded ? "false" : "true");
        const bodyInert = !nextExpanded || isTransitioning;
        if ("inert" in body) {
          body.inert = bodyInert;
        } else if (bodyInert) {
          body.setAttribute("inert", "");
        } else {
          body.removeAttribute("inert");
        }
      }

      function syncState({ isTransitioning = false } = {}) {
        trigger.setAttribute("aria-expanded", isExpanded ? "true" : "false");
        disclosureRoot.classList.toggle("expanded", isExpanded);
        disclosureRoot.classList.toggle("collapsed", !isExpanded);
        setBodyInteractivity(isExpanded, isTransitioning);
        if (typeof syncTrigger === "function") syncTrigger(isExpanded);
      }

      function suppressTransitionOnce() {
        disclosureRoot.classList.add("settings-disclosure-no-motion");
        requestAnimationFrame(() => {
          if (!disposed) disclosureRoot.classList.remove("settings-disclosure-no-motion");
        });
      }

      function setExpanded(nextExpanded, options = {}) {
        if (disposed) return false;
        const normalized = !!nextExpanded;
        if (normalized === isExpanded) return false;
        const animateRequested =
          options.animate === undefined ? animate : options.animate !== false;
        const apply = () => {
          finishTransition();
          isExpanded = normalized;
          const reducedMotion = prefersReducedMotion();
          const shouldAnimate = animateRequested && !reducedMotion;
          syncState({ isTransitioning: shouldAnimate });
          if (!shouldAnimate) {
            if (!reducedMotion) suppressTransitionOnce();
            return;
          }
          transitionState = isExpanded ? "expanding" : "collapsing";
          disclosureRoot.classList.add(transitionState);
          transitionTimer = scheduleSettingsTimeout(finishTransition, 300);
        };
        if (typeof preserveStateChange === "function") preserveStateChange(apply);
        else apply();
        if (typeof onExpandedChange === "function") {
          onExpandedChange(isExpanded, { persist: options.persist !== false });
        }
        return true;
      }

      function toggle(options = {}) {
        return setExpanded(!isExpanded, options);
      }

      function onClick() {
        toggle();
      }

      function onKeyDown(ev) {
        if (ev.target !== trigger || (ev.key !== " " && ev.key !== "Enter")) return;
        ev.preventDefault();
        toggle();
      }

      function onBodyTransitionFinished(ev) {
        if (ev.target !== body || ev.propertyName !== "grid-template-rows") return;
        finishTransition();
      }

      trigger.addEventListener("click", onClick);
      if (triggerTag !== "BUTTON") trigger.addEventListener("keydown", onKeyDown);
      // A reversed transition emits a stale transitioncancel after the new
      // generation starts. Only its transitionend or watchdog may release inert.
      body.addEventListener("transitionend", onBodyTransitionFinished);
      syncState();

      return {
        get expanded() {
          return isExpanded;
        },
        get transitioning() {
          return transitionState;
        },
        setExpanded,
        expand: (options = {}) => setExpanded(true, options),
        collapse: (options = {}) => setExpanded(false, options),
        toggle,
        dispose() {
          if (disposed) return;
          disposed = true;
          finishTransition();
          disclosureRoot.classList.remove("settings-disclosure-no-motion");
          trigger.removeEventListener("click", onClick);
          if (triggerTag !== "BUTTON") trigger.removeEventListener("keydown", onKeyDown);
          body.removeEventListener("transitionend", onBodyTransitionFinished);
        },
      };
    }

    function buildCollapsibleGroup({
      id,
      title = "",
      desc = "",
      summary = null,
      headerContent = null,
      headerAction = null,
      disclosureLabel = "",
      children = [],
      defaultCollapsed = false,
      className = "",
      animateExpansion = true,
    }) {
      const storedState = readCollapsedGroupState();
      let collapsed = Object.hasOwn(storedState, id)
        ? storedState[id] === true
        : !!defaultCollapsed;

      const group = document.createElement("div");
      group.className = `row collapsible-group${className ? ` ${className}` : ""}`;
      group.dataset.groupId = id;

      const header = document.createElement("div");
      header.className = "collapsible-group-header";
      const disclosure = headerAction ? document.createElement("div") : header;
      if (headerAction) {
        header.classList.add("collapsible-group-header-with-action");
        disclosure.className = "collapsible-group-disclosure";
        header.appendChild(disclosure);
      }
      disclosure.setAttribute("role", "button");
      disclosure.setAttribute("tabindex", "0");

      const chevron = createDisclosureChevron("collapsible-group-chevron");
      disclosure.appendChild(chevron);

      if (headerContent) {
        const headerWrap = document.createElement("div");
        headerWrap.className = "collapsible-group-header-content";
        headerWrap.appendChild(headerContent);
        disclosure.appendChild(headerWrap);
      } else {
        const text = document.createElement("div");
        text.className = "collapsible-group-text";
        const label = document.createElement("span");
        label.className = "row-label";
        label.textContent = title;
        text.appendChild(label);
        if (desc) {
          const description = document.createElement("span");
          description.className = "row-desc";
          description.textContent = desc;
          text.appendChild(description);
        }
        disclosure.appendChild(text);
      }

      if (summary) {
        const summaryWrap = document.createElement("div");
        summaryWrap.className = "collapsibleSummary collapsible-group-summary";
        if (typeof summary === "string") summaryWrap.textContent = summary;
        else summaryWrap.appendChild(summary);
        disclosure.appendChild(summaryWrap);
      }

      if (headerAction) {
        const actionWrap = document.createElement("div");
        actionWrap.className = "collapsible-group-header-action";
        actionWrap.appendChild(headerAction);
        header.appendChild(actionWrap);
      }

      const body = document.createElement("div");
      body.className = "collapsible-group-body";
      const bodyInner = document.createElement("div");
      bodyInner.className = "collapsible-group-body-inner";
      for (const child of children) bodyInner.appendChild(child);
      body.appendChild(bodyInner);

      const contentAnimationTimers = new Map();
      function refreshCollapsibleHeight() {
        // Compatibility shim: the grid-based body follows its natural height.
      }

      function mutateCollapsibleBody(mutate) {
        if (typeof mutate !== "function") return;
        // Callers return the newly inserted or revealed elements so existing
        // controls do not replay their entrance animation on every async update.
        const result = mutate();
        if (
          !controller.expanded ||
          controller.transitioning === "collapsing" ||
          prefersReducedMotion()
        )
          return;
        const targets = Array.isArray(result) ? result : [result];
        for (const target of targets) {
          if (!target || !target.classList) continue;
          if (contentAnimationTimers.has(target)) {
            cancelSettingsTimeout(contentAnimationTimers.get(target));
            contentAnimationTimers.delete(target);
          }
          target.classList.remove("collapsible-content-entering");
          void target.offsetWidth;
          target.classList.add("collapsible-content-entering");
          const timer = scheduleSettingsTimeout(() => {
            contentAnimationTimers.delete(target);
            target.classList.remove("collapsible-content-entering");
          }, 240);
          if (timer !== null) contentAnimationTimers.set(target, timer);
        }
      }
      function preserveScrollAnchor(invoke) {
        const scroller = document.getElementById("content");
        if (!scroller || !document.body.contains(header)) {
          invoke();
          return;
        }
        const beforeTop = header.getBoundingClientRect().top;
        const beforeScrollTop = scroller.scrollTop;
        invoke();
        requestAnimationFrame(() => {
          if (!document.body.contains(header)) return;
          const afterTop = header.getBoundingClientRect().top;
          const delta = afterTop - beforeTop;
          if (delta !== 0) scroller.scrollTop = beforeScrollTop + delta;
        });
      }

      group.appendChild(header);
      group.appendChild(body);
      body.classList.add("settings-disclosure-body");
      bodyInner.classList.add("settings-disclosure-body-inner");
      const controller = attachSettingsDisclosure({
        root: group,
        trigger: disclosure,
        body,
        expanded: !collapsed,
        animate: animateExpansion,
        preserveStateChange: preserveScrollAnchor,
        syncTrigger(isExpanded) {
          const actionLabel = isExpanded ? t("collapsibleCollapse") : t("collapsibleExpand");
          disclosure.setAttribute(
            "aria-label",
            disclosureLabel ? `${actionLabel}: ${disclosureLabel}` : actionLabel
          );
        },
        onExpandedChange(isExpanded, { persist }) {
          collapsed = !isExpanded;
          if (!persist) return;
          const nextState = readCollapsedGroupState();
          nextState[id] = collapsed;
          writeCollapsedGroupState(nextState);
        },
      });
      const trackedDisclosure = {
        dispose() {
          controller.dispose();
          for (const [target, timer] of contentAnimationTimers) {
            cancelSettingsTimeout(timer);
            target.classList.remove("collapsible-content-entering");
          }
          contentAnimationTimers.clear();
        },
      };
      registerMountedDisposable(trackedDisclosure);
      group.expand = ({ persist = true, animate = animateExpansion } = {}) => {
        controller.expand({ persist, animate });
      };
      group.refreshCollapsibleHeight = refreshCollapsibleHeight;
      group.mutateCollapsibleBody = mutateCollapsibleBody;
      group.disposeCollapsible = () => {
        disposeMountedDisposable(trackedDisclosure);
      };
      return group;
    }

    function attachActivation(el, invoke) {
      const run = () => {
        if (el.classList.contains("pending")) return;
        el.classList.add("pending");
        Promise.resolve()
          .then(invoke)
          .then((result) => {
            el.classList.remove("pending");
            if (!result || result.status !== "ok") {
              const msg = (result && result.message) || "unknown error";
              showToast(t("toastSaveFailed") + msg, { error: true });
            }
          })
          .catch((err) => {
            el.classList.remove("pending");
            showToast(t("toastSaveFailed") + (err && err.message), { error: true });
          });
      };
      el.addEventListener("click", run);
      el.addEventListener("keydown", (ev) => {
        if (ev.key === " " || ev.key === "Enter") {
          ev.preventDefault();
          run();
        }
      });
    }

    function buildSwitchRow({
      key,
      labelKey,
      descKey,
      invert = false,
      disabled = false,
      descExtraKey = null,
      onToggle = null,
      actionButton = null,
      danger = false,
    }) {
      const row = document.createElement("div");
      row.className = "row";
      row.innerHTML =
        `<div class="row-text">` +
        `<span class="row-label"></span>` +
        `<span class="row-desc"></span>` +
        `</div>` +
        `<div class="row-control"></div>`;
      const labelEl = row.querySelector(".row-label");
      labelEl.textContent = t(labelKey);
      const controlId = nextSettingsSwitchId++;
      labelEl.id = `settings-switch-${controlId}-label`;
      if (danger) labelEl.classList.add("row-label-danger");
      const text = row.querySelector(".row-text");
      const desc = row.querySelector(".row-desc");
      if (descKey) {
        desc.textContent = t(descKey);
        desc.id = `settings-switch-${controlId}-description`;
      } else desc.remove();
      let extraElement = null;
      if (descExtraKey) {
        const extra = document.createElement("span");
        extra.className = "row-desc row-desc-extra";
        extra.textContent = t(descExtraKey);
        text.appendChild(extra);
        extraElement = extra;
      }
      const rowControl = row.querySelector(".row-control");
      const override = state.transientUiState.generalSwitches.get(key);
      const visualOn = override ? override.visualOn : readGeneralSwitchVisual(key, invert);
      const switchControl = buildSwitch({
        checked: visualOn,
        pending: override ? override.pending : false,
        disabled,
        ariaLabelledBy: labelEl.id,
        ariaDescribedBy: descKey ? desc.id : null,
      });
      rowControl.appendChild(switchControl.element);
      state.mountedControls.generalSwitches.set(key, {
        control: switchControl,
        element: switchControl.element,
        invert,
        row,
        text,
        extraElement,
      });
      if (actionButton) {
        const btn = buildButton({ labelKey: actionButton.labelKey, tone: "accent" });
        rowControl.insertBefore(btn, switchControl.element);
        attachActivation(btn, actionButton.invoke);
      }
      attachOptimisticSwitch(switchControl, {
        getCommittedVisual: () => readGeneralSwitchVisual(key, invert),
        getTransientState: () => state.transientUiState.generalSwitches.get(key) || null,
        setTransientState: (value) => state.transientUiState.generalSwitches.set(key, value),
        clearTransientState: (seq) => {
          const current = state.transientUiState.generalSwitches.get(key);
          if (!current || (seq !== undefined && current.seq !== seq)) return;
          state.transientUiState.generalSwitches.delete(key);
        },
        invoke: () => {
          const currentRaw = readGeneralSwitchRaw(key);
          const currentVisual = invert ? !currentRaw : currentRaw;
          const nextVisual = !currentVisual;
          const nextRaw = invert ? !nextVisual : nextVisual;
          if (typeof onToggle === "function") {
            return onToggle({ currentRaw, currentVisual, nextRaw });
          }
          return window.settingsAPI.update(key, nextRaw);
        },
      });
      return row;
    }

    function buildShortcutButton(
      label,
      onClick,
      {
        disabled = false,
        accent = false,
        ariaLabel = null,
        focusKey = null,
        focusFallbackKey = null,
      } = {}
    ) {
      const button = buildButton({
        label,
        disabled,
        tone: accent ? "accent" : "neutral",
        ariaLabel,
        onClick: disabled ? null : onClick,
      });
      if (focusKey) button.setAttribute("data-settings-focus-key", String(focusKey));
      if (focusFallbackKey) {
        button.setAttribute("data-settings-focus-fallback-key", String(focusFallbackKey));
      }
      return button;
    }

    // Generic number-input row used by the Session cleanup group. Mirrors the
    // bubble-policy seconds-input shape but without a toggle axis: label + desc
    // + numeric input + localized unit suffix. Debounces commits so typing
    // doesn't fire a write on every keystroke; reverts on rejection.
    //
    // `toDisplay(ms)` maps the stored ms value -> the integer shown in the
    // input. `fromDisplay(display)` maps the user's input back to ms. The
    // helper does not enforce the cross-field invariant; that's the
    // controller's job (`settings-actions.js`).
    const NUMBER_INPUT_COMMIT_DELAY_MS = 600;
    function buildNumberInputRow({
      key,
      labelKey,
      descKey,
      unitKey,
      toDisplay,
      fromDisplay,
      min,
      max,
      zeroLabelKey = null,
      debounceMs = NUMBER_INPUT_COMMIT_DELAY_MS,
    }) {
      const rowParts = buildSettingRow({
        labelKey,
        descriptionKey: descKey,
        className: "session-cleanup-row",
        controlClassName: "session-cleanup-control",
      });
      const row = rowParts.element;
      const control = rowParts.controlElement;
      const input = buildTextInput({
        type: "text",
        size: "compact",
        className: "bubble-policy-seconds session-cleanup-input",
        inputMode: "numeric",
        maxLength: String(max).length + 1,
        labelledBy: rowParts.labelElement.id,
        describedBy: rowParts.descriptionElement ? rowParts.descriptionElement.id : null,
        onEnter: () => {
          clearCommitTimer();
          commitFromInput();
          input.blur();
        },
      });
      control.appendChild(input);
      const unit = document.createElement("span");
      unit.className = "bubble-policy-unit session-cleanup-unit";
      if (unitKey) {
        unit.textContent = t(unitKey);
        control.appendChild(unit);
      }

      function currentStored() {
        const stored = state.snapshot && state.snapshot[key];
        return Number.isFinite(stored) ? stored : 0;
      }
      function renderValue() {
        const stored = currentStored();
        const display = toDisplay(stored);
        if (stored === 0 && zeroLabelKey) {
          input.value = t(zeroLabelKey);
        } else {
          input.value = String(display);
        }
      }
      renderValue();

      let commitTimer = null;
      let inFlightDisplay = null;
      let commitSeq = 0;
      function clearCommitTimer() {
        if (commitTimer) {
          clearTimeout(commitTimer);
          commitTimer = null;
        }
      }
      function syncFromSnapshot() {
        if (document.activeElement === input) return;
        renderValue();
      }
      function revert() {
        renderValue();
      }
      function commit(nextStored) {
        const seq = ++commitSeq;
        inFlightDisplay = nextStored;
        return window.settingsAPI
          .update(key, nextStored)
          .then((result) => {
            if (seq !== commitSeq) return false;
            inFlightDisplay = null;
            if (!result || result.status !== "ok") {
              const msg = (result && result.message) || "unknown error";
              showToast(t("toastSaveFailed") + msg, { error: true });
              revert();
              return false;
            }
            return true;
          })
          .catch((err) => {
            if (seq !== commitSeq) return false;
            inFlightDisplay = null;
            showToast(t("toastSaveFailed") + (err && err.message), { error: true });
            revert();
            return false;
          });
      }
      function parseInput() {
        const raw = input.value.trim();
        if (raw === "" || (zeroLabelKey && raw === t(zeroLabelKey))) {
          // Treat the localized "Disabled" label as the literal zero.
          return zeroLabelKey ? 0 : null;
        }
        if (!/^[0-9]+(?:\.[0-9]+)?$/.test(raw)) return null;
        const display = Number(raw);
        if (!Number.isFinite(display) || display < min || display > max) return null;
        return display;
      }
      function commitFromInput() {
        const display = parseInput();
        if (display == null) {
          showToast(t("toastSaveFailed") + `${min}-${max}`, { error: true });
          revert();
          return;
        }
        const nextStored = display === 0 ? 0 : fromDisplay(display);
        if (nextStored === currentStored() || nextStored === inFlightDisplay) {
          // No change — just re-render so the input matches the stored value.
          renderValue();
          return;
        }
        void commit(nextStored);
      }
      function scheduleCommit() {
        clearCommitTimer();
        commitTimer = setTimeout(() => {
          commitTimer = null;
          commitFromInput();
        }, debounceMs);
      }

      input.addEventListener("focus", () => {
        // Strip the zero-label so the user types numerics, not localized text.
        const stored = currentStored();
        if (stored === 0 && zeroLabelKey) input.value = "0";
      });
      input.addEventListener("input", () => {
        scheduleCommit();
      });
      input.addEventListener("blur", () => {
        clearCommitTimer();
        commitFromInput();
      });
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          clearCommitTimer();
          revert();
          input.blur();
        }
      });

      const handle = { row, input, syncFromSnapshot };
      state.mountedControls.sessionCleanupControls.set(key, handle);
      return handle;
    }

    return {
      buildSwitch,
      attachOptimisticSwitch,
      buildSection,
      buildButton,
      setButtonState,
      createSettingsDomId,
      hideSettingsTooltip,
      attachDescriptionDisclosure,
      buildStatusLine,
      buildDetailGroup,
      buildSettingRow,
      buildFormField,
      buildSlider,
      buildSliderRow,
      setTextInputState,
      buildTextInput,
      buildSettingsSelect,
      buildTabs,
      buildSegmentedRadio,
      createDisclosureChevron,
      registerMountedDisposable,
      disposeMountedDisposable,
      disposeMountedDisposables,
      attachSettingsDisclosure,
      buildCollapsibleGroup,
      attachActivation,
      buildSwitchRow,
      buildShortcutButton,
      buildNumberInputRow,
    };
  }

  root.ClawdSettingsUiPrimitives = { create };
})(globalThis);
