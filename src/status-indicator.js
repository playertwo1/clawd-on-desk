"use strict";

(function exposeStatusIndicator(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ClawdStatusIndicator = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function buildStatusIndicator() {
  const QUOTA_WARN_AT = 60;
  const QUOTA_HOT_AT = 85;

  const SESSION_STATUS_INDICATORS = Object.freeze({
    running: Object.freeze({
      state: "running",
      shape: "circle",
      className: "dot-running",
      labelKey: "sessionBadgeRunning",
      svg: '<svg class="status-glyph" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><circle cx="6" cy="6" r="4.5" fill="currentColor"/></svg>',
    }),
    done: Object.freeze({
      state: "done",
      shape: "check-badge",
      className: "dot-done",
      labelKey: "sessionBadgeDone",
      svg: '<svg class="status-glyph" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M6 1a5 5 0 1 0 0 10A5 5 0 0 0 6 1Zm-.9 7.5L2.9 6.3l1-1 1.2 1.2 3-3 1 1-4 4Z" fill="currentColor" fill-rule="evenodd"/></svg>',
    }),
    interrupted: Object.freeze({
      state: "interrupted",
      shape: "warning-triangle",
      className: "dot-interrupted",
      labelKey: "sessionBadgeInterrupted",
      svg: '<svg class="status-glyph" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M6 1.2 11 10.2H1L6 1.2Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6 4.5V7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="6" cy="8.7" r="0.8" fill="currentColor"/></svg>',
    }),
    idle: Object.freeze({
      state: "idle",
      shape: "hollow-ring",
      className: "dot-idle",
      labelKey: "sessionBadgeIdle",
      svg: '<svg class="status-glyph" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
    }),
  });

  const QUOTA_SEVERITY_INDICATORS = Object.freeze({
    ok: Object.freeze({
      severity: "ok",
      shape: "none",
      className: "sev-ok",
      labelKey: null,
      svg: "",
    }),
    warn: Object.freeze({
      severity: "warn",
      shape: "triangle",
      className: "sev-warn",
      labelKey: "quotaSeverityWarning",
      svg: '<svg class="severity-glyph" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M6 1.2 11 10.2H1L6 1.2Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6 4.5V7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="6" cy="8.7" r="0.8" fill="currentColor"/></svg>',
    }),
    hot: Object.freeze({
      severity: "hot",
      shape: "octagon",
      className: "sev-hot",
      labelKey: "quotaSeverityCritical",
      svg: '<svg class="severity-glyph" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><polygon points="4,1.2 8,1.2 10.8,4 10.8,8 8,10.8 4,10.8 1.2,8 1.2,4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6 3.8V6.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="6" cy="8.4" r="0.8" fill="currentColor"/></svg>',
    }),
    stale: Object.freeze({
      severity: "stale",
      shape: "dashed-ring",
      className: "is-stale",
      labelKey: "quotaStateStale",
      svg: '<svg class="severity-glyph" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.5 2"/></svg>',
    }),
  });

  const QUOTA_SEVERITY_ALIASES = Object.freeze({
    ok: "ok",
    "sev-ok": "ok",
    warn: "warn",
    "sev-warn": "warn",
    hot: "hot",
    "sev-hot": "hot",
    stale: "stale",
    "is-stale": "stale",
  });

  function normalizeSessionState(state) {
    if (typeof state === "string" && Object.hasOwn(SESSION_STATUS_INDICATORS, state)) {
      return state;
    }
    return "idle";
  }

  function sessionStatusIndicator(state) {
    return SESSION_STATUS_INDICATORS[normalizeSessionState(state)];
  }

  function normalizeQuotaSeverity(severity) {
    if (typeof severity === "string" && Object.hasOwn(QUOTA_SEVERITY_ALIASES, severity)) {
      return QUOTA_SEVERITY_ALIASES[severity];
    }
    return "ok";
  }

  function quotaSeverityFromPercent(usedPercent, options) {
    if (options && options.stale === true) return "stale";
    const p = Number(usedPercent);
    if (!Number.isFinite(p)) return "ok";
    if (p > QUOTA_HOT_AT) return "hot";
    if (p >= QUOTA_WARN_AT) return "warn";
    return "ok";
  }

  function quotaSeverityIndicator(severity) {
    return QUOTA_SEVERITY_INDICATORS[normalizeQuotaSeverity(severity)];
  }

  // Computes a segmented SVG stroke-dasharray that dashes only the filled arc
  // [0, filled] while leaving the unfilled remainder (circumference - filled)
  // open, so stale progress rings stay proportional to their percentage.
  function buildStaleArcDasharray(filled, circumference, dash = 2.8, gap = 2) {
    const circ = Number(circumference);
    if (!Number.isFinite(circ) || circ <= 0) return "0 0";
    const clampedFilled = Math.max(0, Math.min(circ, Number(filled) || 0));
    if (clampedFilled <= 0) return `0 ${circ.toFixed(2)}`;
    const segDash = Number.isFinite(dash) && dash > 0 ? dash : 2.8;
    const segGap = Number.isFinite(gap) && gap > 0 ? gap : 2;
    const parts = [];
    let remaining = clampedFilled;
    while (remaining > 0.01) {
      const d = Math.min(segDash, remaining);
      parts.push(d);
      remaining -= d;
      if (remaining > 0.01) {
        const g = Math.min(segGap, remaining);
        parts.push(g);
        remaining -= g;
      }
    }
    const unfilled = Math.max(0, circ - clampedFilled);
    if (parts.length % 2 === 1) {
      parts.push(unfilled > 0.01 ? unfilled : segGap);
    } else if (unfilled > 0.01) {
      parts[parts.length - 1] += unfilled;
    }
    return parts.map((n) => n.toFixed(2)).join(" ");
  }

  return {
    QUOTA_WARN_AT,
    QUOTA_HOT_AT,
    SESSION_STATUS_INDICATORS,
    QUOTA_SEVERITY_INDICATORS,
    normalizeSessionState,
    sessionStatusIndicator,
    normalizeQuotaSeverity,
    quotaSeverityFromPercent,
    quotaSeverityIndicator,
    buildStaleArcDasharray,
  };
});
