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

    function syncDisclosureExpanded(trigger, expanded) {
      if (!trigger || typeof trigger.setAttribute !== "function") return;
      trigger.setAttribute("aria-expanded", expanded ? "true" : "false");
    }

    return {
      safeFocus,
      isFocusableVisible,
      findFirstFocusableIn,
      focusFirstTarget,
      containsActiveElement,
      restoreFocusBeforeHide,
      syncDisclosureExpanded,
    };
  }
);
