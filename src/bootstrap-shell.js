"use strict";

// Shared bootstrap loading skeleton and error-recovery card for Electron
// renderer windows (Sessions Dashboard and First-Run Onboarding). Runs under
// strict `script-src 'self'` CSP with built-in English fallbacks for failures
// that occur before i18n payloads load.

(function exposeBootstrapShell(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ClawdBootstrapShell = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function buildBootstrapShell() {
  const FALLBACK_STRINGS = Object.freeze({
    bootstrapLoadingSessions: "Loading sessions…",
    bootstrapLoadingTutorial: "Loading getting started…",
    bootstrapErrorDashboardTitle: "Couldn't load sessions",
    bootstrapErrorDashboardBody:
      "Clawd couldn't reach the desktop service while starting up. Try loading your sessions again.",
    bootstrapErrorTutorialTitle: "Couldn't load getting started",
    bootstrapErrorTutorialBody:
      "Clawd couldn't load your setup information while starting up. Try loading it again.",
    bootstrapRetry: "Try again",
    bootstrapRetrying: "Trying again…",
    bootstrapTechnicalDetails: "Technical details",
    bootstrapErrorFallbackDetail: "The desktop service did not respond in time.",
  });

  const ALERT_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<circle cx="12" cy="12" r="9.5"/>' +
    '<line x1="12" y1="8" x2="12" y2="12.5"/>' +
    '<circle cx="12" cy="16" r="0.9" fill="currentColor" stroke="none"/>' +
    "</svg>";

  const CHEVRON_ICON_SVG =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<polyline points="6 3.5 10.5 8 6 12.5"/>' +
    "</svg>";

  const MAX_DETAIL_LENGTH = 500;
  let nextDetailsId = 1;

  function resolveDoc(container, docOption) {
    if (docOption) return docOption;
    if (container && container.ownerDocument) return container.ownerDocument;
    return typeof document !== "undefined" ? document : null;
  }

  function resolveString(translate, key, fallbackOverride) {
    const fallback =
      typeof fallbackOverride === "string" && fallbackOverride.length > 0
        ? fallbackOverride
        : FALLBACK_STRINGS[key] || "";
    if (typeof translate === "function") {
      try {
        const value = translate(key);
        if (typeof value === "string" && value.length > 0 && value !== key) {
          return value;
        }
      } catch {
        // Fall back to built-in English copy if translator throws.
      }
    }
    return fallback;
  }

  function stripControlChars(text) {
    let out = "";
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      const isControl =
        (code >= 0 && code <= 8) ||
        code === 11 ||
        code === 12 ||
        (code >= 14 && code <= 31) ||
        code === 127;
      out += isControl ? " " : text[i];
    }
    return out;
  }

  function sanitizeErrorDetail(err, fallback) {
    const defaultText =
      typeof fallback === "string" && fallback.length > 0
        ? fallback
        : FALLBACK_STRINGS.bootstrapErrorFallbackDetail;
    let raw = "";
    if (typeof err === "string") {
      raw = err;
    } else if (err && typeof err === "object") {
      if (typeof err.message === "string" && err.message.trim()) {
        raw = err.message;
      } else if (typeof err.reason === "string" && err.reason.trim()) {
        raw = err.reason;
      } else if (typeof err.toString === "function") {
        const str = err.toString();
        if (str && str !== "[object Object]") raw = str;
      }
    } else if (err != null) {
      raw = String(err);
    }

    const cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();

    if (!cleaned) return defaultText;
    if (cleaned.length <= MAX_DETAIL_LENGTH) return cleaned;
    return `${cleaned.slice(0, MAX_DETAIL_LENGTH - 1)}…`;
  }

  function replaceContainerChildren(container, nodes) {
    if (!container) return;
    if (typeof container.replaceChildren === "function") {
      container.replaceChildren(...nodes);
      return;
    }
    container.textContent = "";
    for (const node of nodes) {
      if (node) container.appendChild(node);
    }
  }

  function makeEl(doc, tag, className) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function clearLoading(container) {
    if (!container) return;
    if (typeof container.removeAttribute === "function") {
      container.removeAttribute("aria-busy");
    } else if (typeof container.setAttribute === "function") {
      container.setAttribute("aria-busy", "false");
    }
  }

  function renderLoading(container, options) {
    if (!container) return null;
    const opts = options || {};
    const doc = resolveDoc(container, opts.document);
    if (!doc) return null;

    const variant = opts.variant === "tutorial" ? "tutorial" : "dashboard";
    const statusKey =
      variant === "tutorial" ? "bootstrapLoadingTutorial" : "bootstrapLoadingSessions";
    const statusText = resolveString(opts.t, statusKey, opts.statusLabel);

    if (typeof container.setAttribute === "function") {
      container.setAttribute("aria-busy", "true");
    }

    const nodes = [];
    if (opts.srHeading) {
      const srH1 = makeEl(doc, "h1", "sr-only");
      srH1.textContent = opts.srHeading;
      nodes.push(srH1);
    }

    const rootEl = makeEl(doc, "div", `bootstrap-skeleton bootstrap-skeleton-${variant}`);
    rootEl.setAttribute("role", "status");
    rootEl.setAttribute("aria-live", "polite");

    const srLabel = makeEl(doc, "span", "sr-only");
    srLabel.textContent = statusText;
    rootEl.appendChild(srLabel);

    if (variant === "tutorial") {
      const hero = makeEl(doc, "div", "bootstrap-skeleton-circle bootstrap-skeleton-hero");
      hero.setAttribute("aria-hidden", "true");
      const heading = makeEl(doc, "div", "bootstrap-skeleton-bar bootstrap-skeleton-bar-heading");
      heading.setAttribute("aria-hidden", "true");
      const body1 = makeEl(doc, "div", "bootstrap-skeleton-bar bootstrap-skeleton-bar-body");
      body1.setAttribute("aria-hidden", "true");
      const body2 = makeEl(doc, "div", "bootstrap-skeleton-bar bootstrap-skeleton-bar-body-short");
      body2.setAttribute("aria-hidden", "true");
      const control = makeEl(doc, "div", "bootstrap-skeleton-bar bootstrap-skeleton-bar-control");
      control.setAttribute("aria-hidden", "true");
      rootEl.appendChild(hero);
      rootEl.appendChild(heading);
      rootEl.appendChild(body1);
      rootEl.appendChild(body2);
      rootEl.appendChild(control);
    } else {
      const cardCount = Number.isInteger(opts.cardCount) && opts.cardCount > 0 ? opts.cardCount : 3;
      for (let i = 0; i < cardCount; i += 1) {
        const card = makeEl(doc, "div", "bootstrap-skeleton-card");
        card.setAttribute("aria-hidden", "true");
        const avatar = makeEl(doc, "div", "bootstrap-skeleton-circle");
        const lines = makeEl(doc, "div", "bootstrap-skeleton-lines");
        const line1 = makeEl(doc, "div", "bootstrap-skeleton-bar bootstrap-skeleton-bar-title");
        const line2 = makeEl(doc, "div", "bootstrap-skeleton-bar bootstrap-skeleton-bar-sub");
        lines.appendChild(line1);
        lines.appendChild(line2);
        const pill = makeEl(doc, "div", "bootstrap-skeleton-bar bootstrap-skeleton-bar-pill");
        card.appendChild(avatar);
        card.appendChild(lines);
        card.appendChild(pill);
        rootEl.appendChild(card);
      }
    }

    nodes.push(rootEl);
    replaceContainerChildren(container, nodes);
    return rootEl;
  }

  function renderError(container, options) {
    if (!container) return null;
    const opts = options || {};
    const doc = resolveDoc(container, opts.document);
    if (!doc) return null;

    clearLoading(container);

    const variant = opts.variant === "tutorial" ? "tutorial" : "dashboard";
    const titleKey =
      variant === "tutorial" ? "bootstrapErrorTutorialTitle" : "bootstrapErrorDashboardTitle";
    const bodyKey =
      variant === "tutorial" ? "bootstrapErrorTutorialBody" : "bootstrapErrorDashboardBody";

    const titleText = resolveString(opts.t, titleKey, opts.title);
    const bodyText = resolveString(opts.t, bodyKey, opts.body);
    const retryText = resolveString(opts.t, "bootstrapRetry", opts.retryLabel);
    const retryingText = resolveString(opts.t, "bootstrapRetrying", opts.retryingLabel);
    const detailsLabel = resolveString(opts.t, "bootstrapTechnicalDetails", opts.detailsLabel);
    const fallbackDetail = resolveString(
      opts.t,
      "bootstrapErrorFallbackDetail",
      opts.fallbackDetail
    );
    const sanitizedDetail = sanitizeErrorDetail(opts.error, fallbackDetail);

    const nodes = [];
    if (opts.srHeading) {
      const srH1 = makeEl(doc, "h1", "sr-only");
      srH1.textContent = opts.srHeading;
      nodes.push(srH1);
    }

    const shell = makeEl(doc, "div", "bootstrap-error-shell");
    const card = makeEl(doc, "div", "bootstrap-error-card");
    card.setAttribute("role", "alert");

    const badge = makeEl(doc, "div", "bootstrap-error-badge");
    badge.setAttribute("aria-hidden", "true");
    badge.innerHTML = ALERT_ICON_SVG;
    card.appendChild(badge);

    const headingTag = opts.headingTag === "h1" ? "h1" : "h2";
    const heading = makeEl(doc, headingTag, "bootstrap-error-title");
    heading.textContent = titleText;
    card.appendChild(heading);

    const body = makeEl(doc, "p", "bootstrap-error-body");
    body.textContent = bodyText;
    card.appendChild(body);

    const retryBtn = makeEl(doc, "button", "bootstrap-retry-btn");
    retryBtn.type = "button";
    retryBtn.textContent = retryText;
    let retrying = false;
    retryBtn.addEventListener("click", () => {
      if (retrying || retryBtn.disabled) return;
      retrying = true;
      retryBtn.disabled = true;
      retryBtn.setAttribute("aria-busy", "true");
      retryBtn.textContent = retryingText;

      const finish = () => {
        retrying = false;
        retryBtn.disabled = false;
        if (typeof retryBtn.removeAttribute === "function") {
          retryBtn.removeAttribute("aria-busy");
        }
        retryBtn.textContent = retryText;
      };

      if (typeof opts.onRetry !== "function") {
        finish();
        return;
      }

      try {
        const result = opts.onRetry();
        if (result && typeof result.then === "function") {
          result.then(
            () => {
              retrying = false;
            },
            () => {
              finish();
            }
          );
        } else {
          retrying = false;
        }
      } catch {
        finish();
      }
    });
    card.appendChild(retryBtn);

    const detailsSection = makeEl(doc, "div", "bootstrap-details-section");
    const detailsPanelId = `bootstrap-details-panel-${nextDetailsId++}`;

    const detailsToggle = makeEl(doc, "button", "bootstrap-details-toggle");
    detailsToggle.type = "button";
    detailsToggle.setAttribute("aria-expanded", "false");
    detailsToggle.setAttribute("aria-controls", detailsPanelId);

    const detailsTextSpan = makeEl(doc, "span", "bootstrap-details-label");
    detailsTextSpan.textContent = detailsLabel;
    detailsToggle.appendChild(detailsTextSpan);

    const chevron = makeEl(doc, "span", "bootstrap-details-chevron");
    chevron.setAttribute("aria-hidden", "true");
    chevron.innerHTML = CHEVRON_ICON_SVG;
    detailsToggle.appendChild(chevron);

    const detailsPanel = makeEl(doc, "div", "bootstrap-details-panel");
    detailsPanel.id = detailsPanelId;
    detailsPanel.hidden = true;

    const detailsText = makeEl(doc, "p", "bootstrap-details-text");
    detailsText.textContent = sanitizedDetail;
    detailsPanel.appendChild(detailsText);

    detailsToggle.addEventListener("click", () => {
      const expanded = detailsToggle.getAttribute("aria-expanded") === "true";
      detailsToggle.setAttribute("aria-expanded", expanded ? "false" : "true");
      detailsPanel.hidden = expanded;
    });

    detailsSection.appendChild(detailsToggle);
    detailsSection.appendChild(detailsPanel);
    card.appendChild(detailsSection);

    shell.appendChild(card);
    nodes.push(shell);
    replaceContainerChildren(container, nodes);
    return card;
  }

  return Object.freeze({
    FALLBACK_STRINGS,
    sanitizeErrorDetail,
    renderLoading,
    clearLoading,
    renderError,
  });
});
