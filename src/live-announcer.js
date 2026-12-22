"use strict";

// Shared ARIA live-region announcer for Electron renderer surfaces and the
// mobile PWA. Pre-mounts persistent visually hidden polite (role="status") and
// assertive (role="alert") containers at document load so assistive technologies
// reliably announce dynamic status messages without moving keyboard focus
// (WCAG 2.2 SC 4.1.3 / ARIA22 / ARIA19).

(function initLiveAnnouncer(root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ClawdLiveAnnouncer = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function factory(root) {
  const SR_ONLY_STYLES = Object.freeze({
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: "0",
    margin: "-1px",
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
    border: "0",
    pointerEvents: "none",
  });

  const DEFAULT_REPEAT_DELAY_MS = 30;

  function applySrOnlyStyle(node) {
    if (!node) return;
    if (typeof node.className === "string") {
      const classes = node.className.split(/\s+/).filter(Boolean);
      if (!classes.includes("sr-only")) {
        classes.push("sr-only");
        node.className = classes.join(" ");
      }
    } else {
      node.className = "sr-only";
    }
    if (node.style && typeof node.style === "object") {
      for (const key of Object.keys(SR_ONLY_STYLES)) {
        node.style[key] = SR_ONLY_STYLES[key];
      }
    }
  }

  function configureRegion(node, priority) {
    const isAssertive = priority === "assertive";
    if (typeof node.setAttribute === "function") {
      node.setAttribute("role", isAssertive ? "alert" : "status");
      node.setAttribute("aria-live", isAssertive ? "assertive" : "polite");
      node.setAttribute("aria-atomic", "true");
      node.setAttribute("data-clawd-live-region", isAssertive ? "assertive" : "polite");
    }
    applySrOnlyStyle(node);
    return node;
  }

  function resolvePriority(options) {
    if (options === "assertive") return "assertive";
    if (options && (options.priority === "assertive" || options.assertive === true)) {
      return "assertive";
    }
    return "polite";
  }

  function createLiveAnnouncer(options = {}) {
    const doc = Object.prototype.hasOwnProperty.call(options, "doc")
      ? options.doc
      : typeof document !== "undefined"
        ? document
        : null;
    const delayMs =
      Number.isFinite(options.delayMs) && options.delayMs >= 0
        ? options.delayMs
        : DEFAULT_REPEAT_DELAY_MS;

    const scheduleFn =
      typeof options.schedule === "function"
        ? options.schedule
        : (cb) => {
            if (typeof requestAnimationFrame === "function") {
              return { kind: "raf", id: requestAnimationFrame(cb) };
            }
            return { kind: "timeout", id: setTimeout(cb, delayMs) };
          };

    const cancelScheduleFn =
      typeof options.cancelSchedule === "function"
        ? options.cancelSchedule
        : (handle) => {
            if (!handle) return;
            if (handle.kind === "raf" && typeof cancelAnimationFrame === "function") {
              cancelAnimationFrame(handle.id);
            } else if (handle.kind === "timeout") {
              clearTimeout(handle.id);
            }
          };

    const regions = { polite: null, assertive: null };
    const pending = { polite: null, assertive: null };
    let domReadyListener = null;
    let disposed = false;

    function getHostContainer() {
      if (options.container) return options.container;
      if (!doc) return null;
      if (doc.body) return doc.body;
      if (doc.readyState === "loading") return null;
      return doc.documentElement || null;
    }

    function findExistingRegion(container, priority) {
      const selector = `[data-clawd-live-region="${priority}"]`;
      if (container && typeof container.querySelector === "function") {
        const found = container.querySelector(selector);
        if (found) return found;
      }
      if (doc && typeof doc.querySelector === "function") {
        return doc.querySelector(selector);
      }
      return null;
    }

    function ensureRegion(priority) {
      if (regions[priority]) {
        // Re-verify the node is still attached when isConnected is available.
        if (regions[priority].isConnected !== false) {
          return { node: regions[priority], created: false };
        }
        regions[priority] = null;
      }
      if (!doc || typeof doc.createElement !== "function") {
        return { node: null, created: false };
      }
      const container = getHostContainer();
      if (!container || typeof container.appendChild !== "function") {
        return { node: null, created: false };
      }
      const existing = findExistingRegion(container, priority);
      if (existing) {
        configureRegion(existing, priority);
        regions[priority] = existing;
        return { node: existing, created: false };
      }
      const node = doc.createElement("div");
      configureRegion(node, priority);
      node.textContent = "";
      container.appendChild(node);
      regions[priority] = node;
      return { node, created: true };
    }

    function mount() {
      if (disposed || !doc) return { polite: null, assertive: null };
      const container = getHostContainer();
      if (!container) {
        if (!domReadyListener && typeof doc.addEventListener === "function") {
          domReadyListener = () => {
            if (typeof doc.removeEventListener === "function" && domReadyListener) {
              doc.removeEventListener("DOMContentLoaded", domReadyListener);
            }
            domReadyListener = null;
            mount();
          };
          doc.addEventListener("DOMContentLoaded", domReadyListener);
        }
        return { polite: null, assertive: null };
      }
      ensureRegion("polite");
      ensureRegion("assertive");
      return { polite: regions.polite, assertive: regions.assertive };
    }

    function cancelPending(priority) {
      if (pending[priority] != null) {
        cancelScheduleFn(pending[priority]);
        pending[priority] = null;
      }
    }

    function clear(priority) {
      const channels = priority ? [resolvePriority(priority)] : ["polite", "assertive"];
      for (const ch of channels) {
        cancelPending(ch);
        if (regions[ch]) regions[ch].textContent = "";
      }
    }

    function announce(message, announceOptions) {
      if (disposed) return false;
      const text = message == null ? "" : String(message).trim();
      if (!text) return false;

      const priority = resolvePriority(announceOptions);
      const { node, created } = ensureRegion(priority);
      if (!node) return false;

      cancelPending(priority);

      // Never inject text in the same tick a live-region node is created, and
      // clear + re-inject on the next frame/timer when repeating identical text
      // so screen readers reliably announce repeated actions.
      const isRepeat = node.textContent === text;
      if (created || isRepeat) {
        node.textContent = "";
        pending[priority] = scheduleFn(() => {
          pending[priority] = null;
          if (disposed || regions[priority] !== node) return;
          node.textContent = text;
        });
      } else {
        node.textContent = text;
      }
      return true;
    }

    function announcePolite(message) {
      return announce(message, { priority: "polite" });
    }

    function announceAssertive(message) {
      return announce(message, { priority: "assertive" });
    }

    function getRegions() {
      return { polite: regions.polite, assertive: regions.assertive };
    }

    function dispose() {
      disposed = true;
      cancelPending("polite");
      cancelPending("assertive");
      if (domReadyListener && doc && typeof doc.removeEventListener === "function") {
        doc.removeEventListener("DOMContentLoaded", domReadyListener);
        domReadyListener = null;
      }
      for (const ch of ["polite", "assertive"]) {
        const node = regions[ch];
        if (node && typeof node.remove === "function") {
          node.remove();
        } else if (node && node.parentNode && typeof node.parentNode.removeChild === "function") {
          node.parentNode.removeChild(node);
        }
        regions[ch] = null;
      }
    }

    if (options.autoMount !== false) {
      mount();
    }

    return {
      mount,
      announce,
      announcePolite,
      announceAssertive,
      clear,
      getRegions,
      dispose,
    };
  }

  let defaultAnnouncer = null;

  function getDefaultAnnouncer() {
    if (!defaultAnnouncer && typeof document !== "undefined") {
      defaultAnnouncer = createLiveAnnouncer({ doc: document, autoMount: true });
    }
    return defaultAnnouncer;
  }

  // Mount immediately when loaded in a browser/renderer document so live
  // regions exist in the DOM before any status text is injected.
  if (typeof document !== "undefined") {
    getDefaultAnnouncer();
  }

  return {
    SR_ONLY_STYLES,
    createLiveAnnouncer,
    getDefaultAnnouncer,
    mount() {
      const instance = getDefaultAnnouncer();
      return instance ? instance.mount() : { polite: null, assertive: null };
    },
    announce(message, options) {
      const instance = getDefaultAnnouncer();
      return instance ? instance.announce(message, options) : false;
    },
    announcePolite(message) {
      const instance = getDefaultAnnouncer();
      return instance ? instance.announcePolite(message) : false;
    },
    announceAssertive(message) {
      const instance = getDefaultAnnouncer();
      return instance ? instance.announceAssertive(message) : false;
    },
    clear(priority) {
      const instance = getDefaultAnnouncer();
      if (instance) instance.clear(priority);
    },
    getRegions() {
      const instance = getDefaultAnnouncer();
      return instance ? instance.getRegions() : { polite: null, assertive: null };
    },
  };
});
