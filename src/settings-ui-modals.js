"use strict";

(function initSettingsUiModals(root) {
  function create(deps = {}) {
    const { buildButton, setButtonState } = deps;

    let settingsDialogSequence = 0;
    let settingsModalShellSequence = 0;
    let dismissActiveSettingsDialog = null;
    let activeSettingsDialogKind = "";
    const MODAL_FOCUSABLE_SELECTOR = [
      "button",
      "[href]",
      "input",
      "select",
      "textarea",
      "summary",
      '[tabindex]:not([tabindex="-1"])',
    ].join(", ");
    const activeInertCounts = new WeakMap();

    function isElementInsideContainer(container, element) {
      if (!container || !element) return false;
      if (container === element) return true;
      if (typeof container.contains === "function") return container.contains(element);
      let node = element.parentElement || element.parentNode;
      while (node) {
        if (node === container) return true;
        node = node.parentElement || node.parentNode;
      }
      return false;
    }

    function hasElementAttribute(element, name) {
      if (!element) return false;
      if (typeof element.hasAttribute === "function") return element.hasAttribute(name);
      if (typeof element.getAttribute === "function") {
        const value = element.getAttribute(name);
        return value !== null && value !== undefined;
      }
      return false;
    }

    function isElementFocusableInDialog(element, dialog) {
      if (!element || typeof element.focus !== "function") return false;
      if (element.isConnected === false) return false;
      if (element.disabled === true || hasElementAttribute(element, "disabled")) return false;
      if (typeof element.getAttribute === "function") {
        const tabIndexAttr = element.getAttribute("tabindex");
        if (tabIndexAttr === "-1") return false;
      }
      let node = element;
      while (node && node !== dialog) {
        if (node.hidden === true || node.inert === true) return false;
        if (hasElementAttribute(node, "hidden") || hasElementAttribute(node, "inert")) return false;
        if (
          typeof node.getAttribute === "function" &&
          node.getAttribute("aria-hidden") === "true"
        ) {
          return false;
        }
        if (node.style && (node.style.display === "none" || node.style.visibility === "hidden")) {
          return false;
        }
        node = node.parentElement || node.parentNode;
      }
      if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
        return false;
      }
      return true;
    }

    function collectFallbackFocusable(container, out) {
      const children = container && Array.isArray(container.children) ? container.children : [];
      for (const child of children) {
        const tag = String(child.tagName || "").toUpperCase();
        const isNativeFocusable =
          tag === "BUTTON" ||
          tag === "INPUT" ||
          tag === "SELECT" ||
          tag === "TEXTAREA" ||
          tag === "SUMMARY" ||
          (tag === "A" && hasElementAttribute(child, "href"));
        const tabIndexAttr =
          typeof child.getAttribute === "function" ? child.getAttribute("tabindex") : null;
        const hasPositiveOrZeroTabIndex =
          tabIndexAttr !== null &&
          tabIndexAttr !== undefined &&
          tabIndexAttr !== "" &&
          tabIndexAttr !== "-1";
        if (isNativeFocusable || hasPositiveOrZeroTabIndex) out.push(child);
        collectFallbackFocusable(child, out);
      }
    }

    function queryDialogFocusableElements(dialog) {
      if (!dialog) return [];
      let candidates = [];
      if (typeof dialog.querySelectorAll === "function") {
        candidates = Array.from(dialog.querySelectorAll(MODAL_FOCUSABLE_SELECTOR));
      } else {
        collectFallbackFocusable(dialog, candidates);
      }
      return candidates.filter((element) => isElementFocusableInDialog(element, dialog));
    }

    function acquireAppInert(appRoot) {
      if (!appRoot) return;
      const prevCount = activeInertCounts.get(appRoot) || 0;
      activeInertCounts.set(appRoot, prevCount + 1);
      appRoot.inert = true;
      if (typeof appRoot.setAttribute === "function") appRoot.setAttribute("inert", "");
    }

    function releaseAppInert(appRoot) {
      if (!appRoot) return;
      const currentCount = activeInertCounts.get(appRoot) || 0;
      const nextCount = Math.max(0, currentCount - 1);
      if (nextCount === 0) {
        activeInertCounts.delete(appRoot);
        appRoot.inert = false;
        if (typeof appRoot.removeAttribute === "function") appRoot.removeAttribute("inert");
      } else {
        activeInertCounts.set(appRoot, nextCount);
      }
    }

    function attachSettingsModalShell({
      backdrop = null,
      dialog,
      titleEl = null,
      labelledBy = "",
      describedBy = "",
      initialFocus = null,
      dismissOnBackdrop = true,
      dismissOnEscape = true,
      onRequestClose = null,
      appRoot = undefined,
    } = {}) {
      if (!dialog) {
        return {
          getFocusableElements: () => [],
          focusTarget: () => false,
          ensureFocusWithin: () => false,
          dispose: () => {},
        };
      }

      let disposed = false;
      const previousFocus = document.activeElement;
      const shellId = `settings-modal-${++settingsModalShellSequence}`;
      const resolvedAppRoot =
        appRoot !== undefined
          ? appRoot
          : typeof document.querySelector === "function"
            ? document.querySelector(".app")
            : null;

      if (typeof dialog.setAttribute === "function") {
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        if (!hasElementAttribute(dialog, "tabindex")) {
          dialog.setAttribute("tabindex", "-1");
        }
        if (titleEl) {
          if (!titleEl.id) titleEl.id = `${shellId}-title`;
          dialog.setAttribute("aria-labelledby", titleEl.id);
        } else if (labelledBy) {
          dialog.setAttribute("aria-labelledby", labelledBy);
        }
        if (describedBy) {
          dialog.setAttribute("aria-describedby", describedBy);
        }
      }

      acquireAppInert(resolvedAppRoot);

      function requestClose(reason) {
        if (disposed) return;
        if (typeof onRequestClose === "function") {
          onRequestClose(reason);
        } else {
          dispose();
        }
      }

      function getFocusableElements() {
        return queryDialogFocusableElements(dialog);
      }

      function focusTarget(preferred = null) {
        if (disposed) return false;
        const candidate = typeof preferred === "function" ? preferred() : preferred;
        if (
          candidate &&
          isElementInsideContainer(dialog, candidate) &&
          isElementFocusableInDialog(candidate, dialog)
        ) {
          candidate.focus();
          return true;
        }
        const focusable = getFocusableElements();
        if (focusable.length > 0) {
          focusable[0].focus();
          return true;
        }
        if (typeof dialog.focus === "function") {
          dialog.focus();
          return true;
        }
        return false;
      }

      function ensureFocusWithin(preferred = null) {
        if (disposed) return false;
        const active = document.activeElement;
        if (
          active &&
          active !== dialog &&
          isElementInsideContainer(dialog, active) &&
          isElementFocusableInDialog(active, dialog)
        ) {
          return true;
        }
        return focusTarget(preferred);
      }

      function onKeyDown(ev) {
        if (disposed || !ev) return;
        if (ev.key === "Escape" && dismissOnEscape) {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          if (typeof ev.stopPropagation === "function") ev.stopPropagation();
          requestClose("escape");
          return;
        }
        if (ev.key !== "Tab") return;
        const focusable = getFocusableElements();
        if (focusable.length === 0) {
          if (typeof ev.preventDefault === "function") ev.preventDefault();
          if (typeof dialog.focus === "function") dialog.focus();
          return;
        }
        const currentIndex = focusable.indexOf(document.activeElement);
        const nextIndex = ev.shiftKey
          ? currentIndex <= 0
            ? focusable.length - 1
            : currentIndex - 1
          : currentIndex < 0 || currentIndex === focusable.length - 1
            ? 0
            : currentIndex + 1;
        if (typeof ev.preventDefault === "function") ev.preventDefault();
        focusable[nextIndex].focus();
      }

      function onBackdropClick(ev) {
        if (disposed || !dismissOnBackdrop) return;
        if (ev && ev.target === backdrop) requestClose("backdrop");
      }

      if (typeof document.addEventListener === "function") {
        document.addEventListener("keydown", onKeyDown, true);
      }
      if (backdrop && typeof backdrop.addEventListener === "function") {
        backdrop.addEventListener("click", onBackdropClick);
      }

      focusTarget(initialFocus);

      function dispose({ restoreFocus = true } = {}) {
        if (disposed) return;
        disposed = true;
        if (typeof document.removeEventListener === "function") {
          document.removeEventListener("keydown", onKeyDown, true);
        }
        if (backdrop && typeof backdrop.removeEventListener === "function") {
          backdrop.removeEventListener("click", onBackdropClick);
        }
        releaseAppInert(resolvedAppRoot);
        if (
          restoreFocus &&
          previousFocus &&
          previousFocus.isConnected !== false &&
          typeof previousFocus.focus === "function"
        ) {
          previousFocus.focus();
        }
      }

      return {
        getFocusableElements,
        focusTarget,
        ensureFocusWithin,
        dispose,
      };
    }

    function showSettingsDialog({
      title,
      detail,
      detailClassName = "",
      actions,
      bodyNodes = null,
      footerNode = null,
      iconText = "",
      className = "",
      dialogKind = "",
      checkboxLabel = "",
      checkboxChecked = false,
      returnDetails = false,
      dismissOnBackdrop = true,
      dismissOnEscape = true,
      onClose = null,
      initialFocus = null,
    }) {
      const rootNode = document.getElementById("modalRoot");
      if (!rootNode) return Promise.resolve(null);
      if (typeof dismissActiveSettingsDialog === "function") dismissActiveSettingsDialog();
      return new Promise((resolve) => {
        let settled = false;
        let shellController = null;
        const dialogId = `settings-dialog-${++settingsDialogSequence}`;
        const hasCustomContent = !!(bodyNodes || footerNode);
        const overlay = document.createElement("div");
        overlay.className = "modal-backdrop settings-dialog-backdrop settings-confirm-backdrop";

        const modal = document.createElement("div");
        modal.className = [
          "settings-dialog",
          hasCustomContent ? "" : "settings-confirm-modal",
          className,
        ]
          .filter(Boolean)
          .join(" ");

        let icon = null;
        if (iconText) {
          icon = document.createElement("div");
          icon.className = "settings-confirm-icon";
          icon.setAttribute("aria-hidden", "true");
          if (String(iconText) === "!") {
            const createSvgElement = (tagName) =>
              typeof document.createElementNS === "function"
                ? document.createElementNS("http://www.w3.org/2000/svg", tagName)
                : document.createElement(tagName);
            const svg = createSvgElement("svg");
            svg.setAttribute("viewBox", "0 0 20 20");
            svg.setAttribute("focusable", "false");
            const path = createSvgElement("path");
            path.setAttribute("d", "M10 4.2v7.4m0 3.1v.1");
            svg.appendChild(path);
            icon.appendChild(svg);
          } else {
            icon.textContent = String(iconText);
          }
        }

        const titleNode = document.createElement("h2");
        titleNode.id = `${dialogId}-title`;
        titleNode.textContent = title || "";

        let detailNode = null;
        if (!hasCustomContent || detail) {
          detailNode = document.createElement("p");
          detailNode.id = `${dialogId}-detail`;
          if (detailClassName) detailNode.className = detailClassName;
          detailNode.textContent = detail || "";
        }

        let checkboxInput = null;
        let checkboxRow = null;
        if (checkboxLabel) {
          checkboxRow = document.createElement("label");
          checkboxRow.className = "settings-confirm-checkbox";
          checkboxInput = document.createElement("input");
          checkboxInput.type = "checkbox";
          checkboxInput.checked = checkboxChecked === true;
          const checkboxText = document.createElement("span");
          checkboxText.textContent = checkboxLabel;
          checkboxRow.appendChild(checkboxInput);
          checkboxRow.appendChild(checkboxText);
        }

        const actionsNode = document.createElement("div");
        actionsNode.className = "settings-confirm-actions";

        function close(actionId) {
          if (settled) return;
          settled = true;
          if (dismissActiveSettingsDialog === close) {
            dismissActiveSettingsDialog = null;
            activeSettingsDialogKind = "";
          }
          rootNode.innerHTML = "";
          if (typeof onClose === "function") onClose(actionId);
          if (shellController) {
            shellController.dispose();
            shellController = null;
          }
          resolve(
            returnDetails
              ? {
                  actionId,
                  checkboxChecked: !!(checkboxInput && checkboxInput.checked),
                }
              : actionId
          );
        }

        const buttons = footerNode
          ? []
          : (Array.isArray(actions) ? actions : []).map((action) => {
              const tone = action && typeof action.tone === "string" ? action.tone : "neutral";
              const requiresCheckbox = !!(action && action.requireCheckbox && checkboxInput);
              const button = buildButton({
                label: action && action.label ? action.label : "",
                tone,
                size: "large",
                className: tone === "danger" ? "settings-confirm-danger" : "",
                disabled: requiresCheckbox && !checkboxInput.checked,
                onClick: () => {
                  if (requiresCheckbox && !checkboxInput.checked) return;
                  close(action && action.id ? action.id : null);
                },
              });
              actionsNode.appendChild(button);
              return { action, button, requiresCheckbox };
            });
        if (checkboxInput && buttons.some((entry) => entry.requiresCheckbox)) {
          const syncCheckboxGatedActions = () => {
            const checked = !!checkboxInput.checked;
            for (const entry of buttons) {
              if (entry.requiresCheckbox) {
                setButtonState(entry.button, { disabled: !checked });
              }
            }
          };
          syncCheckboxGatedActions();
          checkboxInput.addEventListener("change", syncCheckboxGatedActions);
        }
        dismissActiveSettingsDialog = close;
        activeSettingsDialogKind = dialogKind || "";
        if (icon) modal.appendChild(icon);
        modal.appendChild(titleNode);
        if (detailNode) modal.appendChild(detailNode);
        if (bodyNodes) {
          const nodes = Array.isArray(bodyNodes) ? bodyNodes : [bodyNodes];
          for (const node of nodes) {
            if (node) modal.appendChild(node);
          }
        }
        if (checkboxRow) modal.appendChild(checkboxRow);
        if (footerNode) modal.appendChild(footerNode);
        else modal.appendChild(actionsNode);
        overlay.appendChild(modal);
        rootNode.innerHTML = "";
        rootNode.appendChild(overlay);
        let resolvedInitialFocus = null;
        if (typeof initialFocus === "function") {
          resolvedInitialFocus = () => initialFocus(modal);
        } else if (initialFocus && typeof initialFocus.focus === "function") {
          resolvedInitialFocus = initialFocus;
        } else if (!hasCustomContent) {
          const focusEntry =
            buttons.find((action) => action.action && action.action.defaultFocus) ||
            buttons[buttons.length - 1] ||
            null;
          resolvedInitialFocus = focusEntry ? focusEntry.button : null;
        }
        shellController = attachSettingsModalShell({
          backdrop: overlay,
          dialog: modal,
          titleEl: titleNode,
          describedBy: detailNode ? detailNode.id : "",
          initialFocus: resolvedInitialFocus,
          dismissOnBackdrop,
          dismissOnEscape,
          onRequestClose: () => close(null),
        });
      });
    }

    function showSettingsConfirmModal(options = {}) {
      return showSettingsDialog({ ...options, iconText: "!" });
    }

    function dismissActiveDialogByKind(kind, result) {
      if (activeSettingsDialogKind === kind && typeof dismissActiveSettingsDialog === "function") {
        dismissActiveSettingsDialog(result);
        return true;
      }
      return false;
    }

    return {
      attachSettingsModalShell,
      showSettingsDialog,
      showSettingsConfirmModal,
      dismissActiveDialogByKind,
    };
  }

  root.ClawdSettingsUiModals = { create };
})(globalThis);
