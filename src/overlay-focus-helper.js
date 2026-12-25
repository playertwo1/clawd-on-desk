(function initOverlayFocusHelper(root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.ClawdOverlayFocus = api;
  }
})(
  typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this,
  () => {
    "use strict";

    const FOCUSABLE_SELECTOR = [
      "button:not([disabled])",
      "[href]",
      "input:not([disabled])",
      "select:not([disabled])",
      "textarea:not([disabled])",
      '[tabindex]:not([tabindex="-1"])',
    ].join(", ");

    const NATIVELY_FOCUSABLE_TAGS = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA"]);

    function safeFocus(el) {
      if (!el || typeof el.focus !== "function") return false;
      try {
        el.focus({ preventScroll: true });
        return true;
      } catch {
        try {
          el.focus();
          return true;
        } catch {
          return false;
        }
      }
    }

    function isFocusableVisible(el) {
      if (!el || typeof el !== "object") return false;
      if ("isConnected" in el && el.isConnected === false) return false;
      if (el.disabled === true) return false;
      if (el.hidden === true) return false;
      if (
        el.classList &&
        typeof el.classList.contains === "function" &&
        el.classList.contains("hidden")
      ) {
        return false;
      }
      if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") {
        return false;
      }
      if (el.style && (el.style.display === "none" || el.style.visibility === "hidden")) {
        return false;
      }
      if (typeof globalThis.getComputedStyle === "function") {
        try {
          const computed = globalThis.getComputedStyle(el);
          if (computed && (computed.display === "none" || computed.visibility === "hidden")) {
            return false;
          }
        } catch {
          // Ignore mock elements that are not real DOM Nodes.
        }
      }
      return true;
    }

    function isSelfFocusable(el) {
      if (!isFocusableVisible(el) || typeof el.focus !== "function") return false;
      const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
      if (NATIVELY_FOCUSABLE_TAGS.has(tag)) return true;
      if (typeof el.getAttribute === "function") {
        const tabindex = el.getAttribute("tabindex");
        if (tabindex !== null && tabindex !== "" && Number(tabindex) >= 0) return true;
      }
      if (typeof el.tabIndex === "number" && el.tabIndex >= 0 && tag === "") {
        return true;
      }
      return false;
    }

    function findFirstFocusableIn(container) {
      if (!isFocusableVisible(container)) return null;
      if (typeof container.querySelectorAll === "function") {
        const nodes = container.querySelectorAll(FOCUSABLE_SELECTOR);
        for (const node of nodes) {
          if (isFocusableVisible(node) && typeof node.focus === "function") {
            return node;
          }
        }
      }
      return isSelfFocusable(container) ? container : null;
    }

    function resolveCandidate(candidate, doc) {
      if (!candidate) return null;
      if (typeof candidate === "function") {
        try {
          return candidate();
        } catch {
          return null;
        }
      }
      if (typeof candidate === "string") {
        const targetDoc = doc || (typeof document !== "undefined" ? document : null);
        if (!targetDoc) return null;
        if (typeof targetDoc.querySelector === "function") {
          return targetDoc.querySelector(candidate);
        }
        if (candidate.startsWith("#") && typeof targetDoc.getElementById === "function") {
          return targetDoc.getElementById(candidate.slice(1));
        }
        return null;
      }
      return candidate;
    }

    function focusFirstTarget(candidates, doc) {
      if (!Array.isArray(candidates)) return null;
      for (const candidate of candidates) {
        const el = resolveCandidate(candidate, doc);
        if (!el || !isFocusableVisible(el)) continue;
        if (isSelfFocusable(el)) {
          if (safeFocus(el)) return el;
          continue;
        }
        const descendant = findFirstFocusableIn(el);
        if (descendant && safeFocus(descendant)) {
          return descendant;
        }
        if (typeof el.focus === "function" && typeof el.tagName !== "string") {
          if (safeFocus(el)) return el;
        }
      }
      return null;
    }

    function containsActiveElement(container, doc) {
      const targetDoc = doc || (typeof document !== "undefined" ? document : null);
      const active = targetDoc ? targetDoc.activeElement : null;
      if (!container || !active) return false;
      if (active === container) return true;
      if (typeof container.contains === "function") {
        try {
          return container.contains(active);
        } catch {
          // Fallback to parentNode traversal below.
        }
      }
      let current = active.parentNode || null;
      while (current) {
        if (current === container) return true;
        current = current.parentNode || null;
      }
      return false;
    }

    function restoreFocusBeforeHide(container, fallbackCandidates, doc) {
      if (!containsActiveElement(container, doc)) return null;
      return focusFirstTarget(fallbackCandidates, doc);
    }

    function getFocusableElements(container) {
      if (!isFocusableVisible(container)) return [];
      const results = [];
      if (typeof container.querySelectorAll === "function") {
        const nodes = container.querySelectorAll(FOCUSABLE_SELECTOR);
        for (const node of nodes) {
          if (isFocusableVisible(node) && typeof node.focus === "function") {
            results.push(node);
          }
        }
      }
      return results;
    }

    function createModalFocusController(options) {
      const opts = options && typeof options === "object" ? options : {};
      const dialog = opts.dialog || null;
      const backgroundSelectors = Array.isArray(opts.backgroundSelectors)
        ? opts.backgroundSelectors
        : [];
      const fallbackFocus = opts.fallbackFocus || null;
      const onEscape = typeof opts.onEscape === "function" ? opts.onEscape : null;
      let active = false;
      let activeDoc = null;
      let previousFocus = null;
      let savedBackgrounds = [];

      function resolveBackgroundElements(targetDoc) {
        const seen = new Set();
        const elements = [];
        for (const selector of backgroundSelectors) {
          const el = resolveCandidate(selector, targetDoc);
          if (el && el !== dialog && !seen.has(el)) {
            seen.add(el);
            elements.push(el);
          }
        }
        return elements;
      }

      function handleKeydown(event) {
        if (!active || !dialog || !event) return;
        if (
          dialog.classList &&
          typeof dialog.classList.contains === "function" &&
          dialog.classList.contains("hidden")
        ) {
          return;
        }
        if (event.key === "Escape" && onEscape) {
          if (typeof event.preventDefault === "function") event.preventDefault();
          onEscape(event);
          return;
        }
        if (event.key !== "Tab") return;
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          if (typeof event.preventDefault === "function") event.preventDefault();
          safeFocus(dialog);
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const current = activeDoc ? activeDoc.activeElement : null;
        const inside = containsActiveElement(dialog, activeDoc);
        if (event.shiftKey) {
          if (!inside || current === first || current === dialog) {
            if (typeof event.preventDefault === "function") event.preventDefault();
            safeFocus(last);
          }
        } else if (!inside || current === last) {
          if (typeof event.preventDefault === "function") event.preventDefault();
          safeFocus(first);
        }
      }

      function activate(activateOptions) {
        const aOpts = activateOptions && typeof activateOptions === "object" ? activateOptions : {};
        const targetDoc =
          aOpts.doc || opts.doc || (typeof document !== "undefined" ? document : null);
        if (active) {
          deactivate({ restoreFocus: false });
        }
        activeDoc = targetDoc;
        previousFocus =
          "restoreTarget" in aOpts
            ? aOpts.restoreTarget
            : targetDoc
              ? targetDoc.activeElement || null
              : null;
        savedBackgrounds = resolveBackgroundElements(targetDoc).map((el) => {
          const prevInertProp = Boolean(el.inert);
          const prevInertAttr =
            typeof el.getAttribute === "function" ? el.getAttribute("inert") : null;
          const prevAriaHidden =
            typeof el.getAttribute === "function" ? el.getAttribute("aria-hidden") : null;
          el.inert = true;
          if (typeof el.setAttribute === "function") {
            el.setAttribute("inert", "");
            el.setAttribute("aria-hidden", "true");
          }
          return { el, prevInertProp, prevInertAttr, prevAriaHidden };
        });
        active = true;
        if (activeDoc && typeof activeDoc.addEventListener === "function") {
          activeDoc.addEventListener("keydown", handleKeydown);
        }
      }

      function deactivate(deactivateOptions) {
        const dOpts =
          deactivateOptions && typeof deactivateOptions === "object" ? deactivateOptions : {};
        const shouldRestore = dOpts.restoreFocus !== false;
        const targetDoc =
          activeDoc || opts.doc || (typeof document !== "undefined" ? document : null);
        const restoreCandidate = previousFocus;
        active = false;
        if (activeDoc && typeof activeDoc.removeEventListener === "function") {
          activeDoc.removeEventListener("keydown", handleKeydown);
        }
        for (const entry of savedBackgrounds) {
          const { el, prevInertProp, prevInertAttr, prevAriaHidden } = entry;
          el.inert = prevInertProp;
          if (prevInertAttr === null) {
            if (typeof el.removeAttribute === "function") el.removeAttribute("inert");
          } else if (typeof el.setAttribute === "function") {
            el.setAttribute("inert", prevInertAttr);
          }
          if (prevAriaHidden === null) {
            if (typeof el.removeAttribute === "function") el.removeAttribute("aria-hidden");
          } else if (typeof el.setAttribute === "function") {
            el.setAttribute("aria-hidden", prevAriaHidden);
          }
        }
        savedBackgrounds = [];
        previousFocus = null;
        activeDoc = null;
        if (shouldRestore) {
          const fallbacks = Array.isArray(fallbackFocus) ? fallbackFocus : [fallbackFocus];
          return focusFirstTarget([restoreCandidate, ...fallbacks].filter(Boolean), targetDoc);
        }
        return null;
      }

      return {
        activate,
        deactivate,
        handleKeydown,
        isActive: () => active,
      };
    }

    function syncDisclosureExpanded(trigger, expanded) {
      if (!trigger || typeof trigger.setAttribute !== "function") return;
      trigger.setAttribute("aria-expanded", expanded ? "true" : "false");
    }

    return {
      safeFocus,
      isFocusableVisible,
      findFirstFocusableIn,
      getFocusableElements,
      focusFirstTarget,
      containsActiveElement,
      restoreFocusBeforeHide,
      createModalFocusController,
      syncDisclosureExpanded,
    };
  }
);
