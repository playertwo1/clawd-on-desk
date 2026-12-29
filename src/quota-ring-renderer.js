"use strict";

// ── Quota "Orbit" ring cluster (renderer) ──
// One coin per (source, provider). A coin carries up to two concentric rings:
// the outer for the shorter/rolling window, the inner for the weekly window.
// The arc can present USED percent (full = nearly exhausted) or REMAINING
// percent (full = plenty left). Severity still follows usedPercent, so changing
// the presentation never changes warning semantics. A healthy ring is colored
// by identity (provider + logical window, see identityClass) rather than by
// headroom, because severity has only three steps and would paint two healthy
// windows the same color; crossing a threshold hands the ring over to
// amber/red. Window labels come from
// each bucket's windowMinutes, never a hard-coded 5h/7d. The main process
// (session-hud.js) sizes/positions the window and passes the side.

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const DEFAULT_QUOTA_STALE_AFTER_MS = 5 * 60 * 1000;
const PROVIDER_STALE_AFTER_MS = Object.freeze({
  kimiQuota: 7 * 60 * 1000,
  deepseekQuota: 12 * 60 * 1000,
});
const MAX_COINS = 3; // must match quota-ring-geometry RING_MAX_COINS

// Mirrors RING_PROVIDERS in quota-ring-geometry.js (that file is CommonJS; this
// runs in the browser and cannot require it). Antigravity reports two quota
// families; each physical ring selects the most constrained candidate for its
// timescale while the Dashboard keeps the full breakdown.
const RING_PROVIDERS = [
  {
    key: "antigravityQuota",
    label: "Antigravity",
    outer: [
      {
        field: "geminiFiveHour",
        fallback: "5h",
        familyKey: "dashboardQuotaGroupGemini",
        shortFamily: "G",
      },
      {
        field: "thirdPartyFiveHour",
        fallback: "5h",
        familyKey: "dashboardQuotaGroupThirdParty",
        shortFamily: "C/G",
      },
    ],
    inner: [
      {
        field: "geminiWeekly",
        fallback: "7d",
        familyKey: "dashboardQuotaGroupGemini",
        shortFamily: "G",
      },
      {
        field: "thirdPartyWeekly",
        fallback: "7d",
        familyKey: "dashboardQuotaGroupThirdParty",
        shortFamily: "C/G",
      },
    ],
  },
  {
    key: "claudeQuota",
    label: "Claude",
    outer: [{ field: "claudeFiveHour", fallback: "5h" }],
    inner: [{ field: "claudeWeekly", fallback: "7d" }],
  },
  {
    key: "codexQuota",
    label: "Codex",
    outer: [{ field: "codexFiveHour", fallback: "5h" }],
    inner: [{ field: "codexWeekly", fallback: "7d" }],
  },
  {
    key: "kimiQuota",
    label: "Kimi",
    outer: [{ field: "kimiFiveHour", fallback: "5h" }],
    inner: [{ field: "kimiWeekly", fallback: "7d" }],
  },
  {
    key: "deepseekQuota",
    label: "DeepSeek",
    kind: "balance",
    outer: [{ field: "deepseekBalance", fallback: "" }],
    inner: [],
  },
];

// Coin ring geometry (SVG user units == the coin's 26px box).
const CX = 13;
const CY = 13;
const OUTER_R = 11;
const OUTER_SW = 3;
const INNER_R = 6.8;
const INNER_SW = 2.6;
// Provider logos are square PNGs with their own padding. Clip them to a circle
// (avatar mask) and oversize past the clip so the mark fills the circle instead
// of floating small inside the PNG's whitespace.
const GLYPH_ZOOM = 1.35;
// Per-provider override, because the exporter does not give every glyph the
// same share of its canvas (see scripts/export-agent-icons.js):
//
//   plain marks           artwork fills 56 of 64  -> zoom 64/56
//   contrast-tile marks   artwork fills 40 of 64, inside a 56px light plate
//                         -> zoom 64/40
//
// A single 1.35 for both is what made the Codex mark look 29% smaller than
// Claude's and wear a visible frame: 1.35 shows the middle 47 units, so a
// 40-unit mark floats with 7 units of its plate still in frame. Zooming to
// 64/40 fills the hole with the mark itself and pushes the plate past the clip,
// which is also why the frame disappears — and the plate (#f4f4f4) is within a
// couple of levels of the coin's own plate (#f6f6f8), so nothing shows at the
// seam. The tile exists so these black-on-transparent marks survive the dark
// HUD and Dashboard surfaces; a coin already puts them on a light plate, so
// here it is pure cost. test/session-hud-style.test.js pins this mapping
// against the exporter's own manifest so a new provider cannot miss it.
// Tiled marks get a little breathing room rather than a flush fit. Filling the
// hole exactly (64/40) is geometrically "equal" to the plain marks but not
// visually: OpenAI's six-blade spiral has thin interlocking strokes, and at the
// coin's ~10.6px glyph circle its stroke gaps fall under a pixel and antialias
// into a grey smudge. Claude's starburst survives flush because it is radial,
// thick, and mostly empty. So 40 units of artwork are laid out at 90% of the
// hole — 40 / 0.9 = 44.4 — which still pushes the plate past the clip (the
// frame stays gone) without crowding the strokes.
const GLYPH_ZOOM_BY_PROVIDER = {
  antigravityQuota: 64 / 56,
  claudeQuota: 64 / 56,
  codexQuota: 64 / 44.4,
  kimiQuota: 64 / 56,
  deepseekQuota: 64 / 56,
};
let coinClipSeq = 0;

let payload = {
  accountQuota: [],
  quotaAgentIcons: {},
  displayMode: "used",
  hiddenQuotaProviders: [],
  shownQuotaProviders: null,
  side: "left",
  translations: {},
};
const clusterEl = document.getElementById("cluster");

function t(key) {
  const dict = payload && payload.translations ? payload.translations : {};
  return dict[key] || key;
}

function quotaDisplayMode() {
  return payload && payload.displayMode === "remaining" ? "remaining" : "used";
}

function quotaDisplayPercent(usedPercent) {
  const used = Math.max(0, Math.min(100, Number(usedPercent) || 0));
  return quotaDisplayMode() === "remaining" ? 100 - used : used;
}

function formatWindowLabel(windowMinutes, fallbackLabel) {
  const minutes = Number(windowMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return fallbackLabel;
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${Math.round(minutes)}m`;
}

// One definition of the thresholds: the ring's color, the pulse, and whether
// the readout yields to the binding window all key off the same two numbers.
const WARN_AT = 60; // >= this is amber
const HOT_AT = 85; // > this is red (and pulses)

function severityClass(usedPercent) {
  const p = Number(usedPercent);
  if (!Number.isFinite(p)) return "sev-ok";
  if (p > HOT_AT) return "sev-hot";
  if (p >= WARN_AT) return "sev-warn";
  return "sev-ok";
}

// Identity hint for the stylesheet: a healthy ring is colored by (provider,
// logical window) so the rolling and weekly windows stay tellable apart —
// severity alone paints both the same color whenever both are healthy. The
// slot argument is the window's LOGICAL timescale, not the physical ring it
// is drawn on: a provider reporting only its weekly window (Codex, since the
// 5h window was retired) draws that ring at the outer radius yet still wears
// the weekly/inner hue — the same hue the Dashboard paints its Weekly bar,
// so a color names one window across both surfaces.
// Appended last so the "sev-x is-near" pair stays contiguous.
function identityClass(providerKey, ringSlot) {
  return `pv-${providerKey} rg-${ringSlot}`;
}

function staleAfterMs(providerKey) {
  return PROVIDER_STALE_AFTER_MS[providerKey] || DEFAULT_QUOTA_STALE_AFTER_MS;
}

// Window reset on wall clock: the pre-reset number would read high, so an
// expired bucket becomes a dim 0 ("reset, nothing reported since").
function liveBucket(group, field, now) {
  const bucket = group && group[field];
  if (!bucket || typeof bucket !== "object") return null;
  if (bucket.expired === true || (Number.isFinite(bucket.resetAt) && bucket.resetAt <= now)) {
    return { ...bucket, usedPercent: 0, expired: true };
  }
  return bucket;
}

function providerSeenAt(provider) {
  const lastSeenAt = Number(provider && provider.lastSeenAt);
  if (Number.isFinite(lastSeenAt)) return lastSeenAt;
  const updatedAt = Number(provider && provider.updatedAt);
  return Number.isFinite(updatedAt) ? updatedAt : null;
}

function providerHasDrawableQuota(source, def) {
  const provider = source && source[def.key];
  const group = provider && provider.group;
  if (!group) return false;
  if (def.kind === "balance") {
    return def.outer.some((candidate) =>
      globalThis.ClawdQuotaBalance.isDrawableBalanceBucket(group[candidate.field])
    );
  }
  return [...def.outer, ...def.inner].some(
    (candidate) => group[candidate.field] && typeof group[candidate.field] === "object"
  );
}

// Select one candidate for a physical ring. A live bucket always beats a reset
// bucket; among equally live candidates the highest used percentage is the
// most constrained. This keeps Antigravity to one coin while never silently
// dropping its Claude/GPT quota family.
function selectRingWindow(group, candidates, now, ring, providerSeenAtValue, providerKey) {
  let selected = null;
  for (const candidate of candidates) {
    const bucket = liveBucket(group, candidate.field, now);
    if (!bucket) continue;
    const reset = bucket.expired === true;
    const pct = Math.max(0, Math.min(100, Number(bucket.usedPercent) || 0));
    const bucketSeenAt = Number(bucket.lastSeenAt);
    const seenAt = Number.isFinite(bucketSeenAt) ? bucketSeenAt : providerSeenAtValue;
    const stale = Number.isFinite(seenAt) && now - seenAt > staleAfterMs(providerKey);
    if (
      !selected ||
      (selected.reset && !reset) ||
      (selected.reset === reset && selected.stale && !stale) ||
      (selected.reset === reset && selected.stale === stale && pct > selected.pct)
    ) {
      selected = { bucket, candidate, reset, pct, stale, seenAt };
    }
  }
  if (!selected) return null;
  const baseLabel = formatWindowLabel(selected.bucket.windowMinutes, selected.candidate.fallback);
  const family = selected.candidate.familyKey ? t(selected.candidate.familyKey) : "";
  return {
    pct: selected.pct,
    label: selected.candidate.shortFamily
      ? `${selected.candidate.shortFamily}·${baseLabel}`
      : baseLabel,
    detailLabel: family ? `${family} · ${baseLabel}` : baseLabel,
    reset: selected.reset,
    resetAt: selected.bucket.resetAt,
    ring,
    field: selected.candidate.field,
    stale: selected.stale,
    seenAt: selected.seenAt,
  };
}

// Build the visual model for one coin from a source's provider group.
function buildCoinModel(source, def, now, multiSource, hasExtraCodexProfile) {
  const provider = source[def.key];
  const group = provider && provider.group;
  if (!providerHasDrawableQuota(source, def)) return null;
  const providerSeen = providerSeenAt(provider);
  const outer = selectRingWindow(group, def.outer, now, "outer", providerSeen, def.key);
  const inner = selectRingWindow(group, def.inner, now, "inner", providerSeen, def.key);
  if (!outer && !inner) return null;

  const windows = [];
  if (outer) windows.push(outer);
  if (inner) windows.push(inner);

  const allReset = windows.every((w) => w.reset);
  // Binding window = the most-constrained live window (max used, tie → outer).
  const live = windows.filter((w) => !w.reset);
  const freshLive = live.filter((w) => !w.stale);
  const bindingCandidates = freshLive.length ? freshLive : live;
  let binding = null;
  for (const w of bindingCandidates) {
    if (!binding || w.pct > binding.pct) binding = w;
  }
  // The compact readout answers the common "what is my rolling-window usage?"
  // question, so it prefers the rolling window while that is fresh — never
  // presenting an old rolling number as live when the weekly window has a
  // newer confirmation.
  //
  // But it yields to the binding window once that crosses a warning threshold.
  // Otherwise the number and the alert describe different windows: 30% rolling
  // over 90% weekly printed "30% 5h" — the most reassuring reading available —
  // while the only thing reporting trouble was the inner ring's color. That
  // left color as the sole carrier of the alert, which fails anyone with a
  // color-vision deficiency, fails a glance that reads the digits, and (in the
  // 60-85 band, where nothing pulses) has no other channel at all.
  const restingWindow =
    outer && !outer.stale ? outer : inner && !inner.stale ? inner : outer || inner;
  const displayWindow =
    binding && binding.pct >= WARN_AT && binding !== restingWindow ? binding : restingWindow;
  const stale = windows.every((w) => w.stale);
  const state = allReset ? "reset" : stale ? "stale" : "live";
  const near = state === "live" && binding && binding.pct > HOT_AT;

  const localSourceLabel =
    hasExtraCodexProfile && def.key === "codexQuota"
      ? t("dashboardQuotaSectionCodex")
      : t("dashboardQuotaSourceLocal");
  // An additional local Codex profile must identify itself even when the
  // default profile has no quota to render.
  const namedLocalCodex =
    typeof source.sourceKey === "string" && source.sourceKey.startsWith("codex-profile:");
  const visibleHost = multiSource || namedLocalCodex ? source.host || localSourceLabel : null;
  return {
    providerKey: def.key,
    kind: def.kind || "window",
    balance: def.kind === "balance" ? group[outer.field] : null,
    label: def.label,
    host: visibleHost || source.host || null,
    // Stable identity from the store, distinct from the display label: two
    // trusted remote profiles may share one host string, so anything keyed per
    // source has to use this instead.
    sourceKey: source.sourceKey === undefined ? null : source.sourceKey,
    sourceMarker: visibleHost,
    glyphUrl: payload.quotaAgentIcons && payload.quotaAgentIcons[def.key],
    windows,
    binding,
    displayWindow,
    // Kept so the flashback can hand the readout back to the rolling number at
    // the moments it is asked about — yielding the headline was right, but
    // dropping the quiet number entirely trades one blind spot for another.
    restingWindow,
    state,
    near: !!near,
  };
}

// Mirrors collectQuotaCoins in quota-ring-geometry.js. Provider-first ordering
// intentionally precedes source order. Multiple sources consume separate coins;
// host markers count only the sources that survive the cap and actually draw.
function collectCoins(now) {
  const sources = Array.isArray(payload.accountQuota) ? payload.accountQuota : [];
  const shown = Array.isArray(payload.shownQuotaProviders)
    ? new Set(payload.shownQuotaProviders)
    : null;
  const hidden = new Set(
    Array.isArray(payload.hiddenQuotaProviders) ? payload.hiddenQuotaProviders : []
  );
  const entries = [];
  for (const def of RING_PROVIDERS) {
    if (shown ? !shown.has(def.key) : hidden.has(def.key)) continue;
    for (const source of sources) {
      if (!providerHasDrawableQuota(source, def)) continue;
      entries.push({ source, def });
      if (entries.length === MAX_COINS) break;
    }
    if (entries.length === MAX_COINS) break;
  }
  const multiSource = new Set(entries.map(({ source }) => source)).size > 1;
  const hasExtraCodexProfile = entries.some(
    ({ source }) =>
      typeof source.sourceKey === "string" && source.sourceKey.startsWith("codex-profile:")
  );
  // Both sides use providerHasDrawableQuota, so accepted buckets produce the
  // same count. Keep the null guard as a backstop for future model changes.
  return entries
    .map(({ source, def }) => buildCoinModel(source, def, now, multiSource, hasExtraCodexProfile))
    .filter(Boolean);
}

function applyRingCircleAttrs(c, cls, r, sw, dashFill) {
  c.setAttribute("class", cls);
  c.setAttribute("r", String(r));
  c.setAttribute("stroke-width", String(sw));
  if (dashFill) {
    const circ = 2 * Math.PI * r;
    const filled = (Math.max(0, Math.min(100, dashFill.pct)) / 100) * circ;
    if (dashFill.stale) {
      const statusApi = globalThis.ClawdStatusIndicator;
      const dashArray =
        statusApi && typeof statusApi.buildStaleArcDasharray === "function"
          ? statusApi.buildStaleArcDasharray(filled, circ)
          : `${filled.toFixed(2)} ${circ.toFixed(2)}`;
      c.setAttribute("stroke-linecap", "butt");
      c.setAttribute("stroke-dasharray", dashArray);
    } else {
      c.setAttribute("stroke-linecap", "round");
      c.setAttribute("stroke-dasharray", `${filled.toFixed(2)} ${circ.toFixed(2)}`);
    }
    c.setAttribute("transform", `rotate(-90 ${CX} ${CY})`);
  }
}

function ringCircle(cls, r, sw, dashFill) {
  const c = document.createElementNS(SVG_NS, "circle");
  c.setAttribute("cx", String(CX));
  c.setAttribute("cy", String(CY));
  c.setAttribute("fill", "none");
  applyRingCircleAttrs(c, cls, r, sw, dashFill);
  return c;
}

function describeCoinSvg(model) {
  const dual = model.windows.length > 1;
  const outer = model.windows.find((w) => w.ring === "outer") || model.windows[0];
  const inner = model.windows.find((w) => w.ring === "inner");

  // The track carries the identity classes too: it is the same hue as the fill,
  // just laid down faintly as a bed (see quota-ring.html). A reset ring draws no
  // fill at all, so its bed is the only thing left — it must not fall back to
  // grey there, and it gets its own class so the bed can be strengthened for
  // exactly that state. Per RING, not per row: .coin-row.is-reset only exists
  // when EVERY window reset, so "one window reset while the other is live" —
  // the common case right after a 5h rollover — falls straight through it.
  const bedOnly = (w) => !!w && w.reset === true && quotaDisplayMode() === "used";
  // Staleness belongs to a bucket, not necessarily the whole provider. A
  // presence-aware partial update can refresh weekly while leaving 5h old (or
  // vice versa), so each physical ring carries its own class. The row-level
  // state remains useful when every reported window is stale.
  const staleClass = (w) => (w && w.stale ? " is-stale" : "");
  // Identity classes come from each window's LOGICAL slot (outer.ring), so a
  // single-window provider drawn at the outer radius still wears the hue of
  // the window it is actually reporting (see identityClass).
  const outerTrackClass = `track ${identityClass(model.providerKey, outer.ring)}${bedOnly(outer) ? " is-reset-bed" : ""}${staleClass(outer)}`;
  const hasOuterFill = !!(outer && (!outer.reset || quotaDisplayMode() === "remaining"));
  const outerFill = hasOuterFill
    ? {
        cls: `fill ${outer.reset ? "sev-reset" : severityClass(outer.pct)}${!outer.reset && model.near && model.binding === outer ? " is-near" : ""} ${identityClass(model.providerKey, outer.ring)}${staleClass(outer)}`,
        dashFill: {
          pct:
            model.kind === "balance"
              ? 100 - outer.pct
              : outer.reset
                ? 100
                : quotaDisplayPercent(outer.pct),
          stale: outer.stale === true,
        },
      }
    : null;

  const innerTrackClass = dual
    ? `track ${identityClass(model.providerKey, inner.ring)}${bedOnly(inner) ? " is-reset-bed" : ""}${staleClass(inner)}`
    : null;
  const hasInnerFill = !!(dual && inner && (!inner.reset || quotaDisplayMode() === "remaining"));
  const innerFill = hasInnerFill
    ? {
        cls: `fill ${inner.reset ? "sev-reset" : severityClass(inner.pct)}${!inner.reset && model.near && model.binding === inner ? " is-near" : ""} ${identityClass(model.providerKey, inner.ring)}${staleClass(inner)}`,
        dashFill: {
          pct: inner.reset ? 100 : quotaDisplayPercent(inner.pct),
          stale: inner.stale === true,
        },
      }
    : null;

  const hasGlyph = !!model.glyphUrl;
  const shape = `${dual ? 2 : 1}:${hasOuterFill ? 1 : 0}:${hasInnerFill ? 1 : 0}:${hasGlyph ? 1 : 0}`;
  return {
    dual,
    shape,
    outerTrackClass,
    outerFill,
    innerTrackClass,
    innerFill,
    hasGlyph,
    glyphUrl: model.glyphUrl || null,
  };
}

function buildCoinSvgEntry(model) {
  const spec = describeCoinSvg(model);
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "coin");
  svg.setAttribute("viewBox", "0 0 26 26");
  svg.setAttribute("aria-hidden", "true");

  const outerTrack = ringCircle(spec.outerTrackClass, OUTER_R, OUTER_SW, null);
  svg.appendChild(outerTrack);

  let outerFill = null;
  if (spec.outerFill) {
    outerFill = ringCircle(spec.outerFill.cls, OUTER_R, OUTER_SW, spec.outerFill.dashFill);
    svg.appendChild(outerFill);
  }

  let innerTrack = null;
  let innerFill = null;
  if (spec.dual) {
    innerTrack = ringCircle(spec.innerTrackClass, INNER_R, INNER_SW, null);
    svg.appendChild(innerTrack);
    if (spec.innerFill) {
      innerFill = ringCircle(spec.innerFill.cls, INNER_R, INNER_SW, spec.innerFill.dashFill);
      svg.appendChild(innerFill);
    }
  }

  // Center token: a single-ring coin owns the whole inner hole; a dual-ring
  // coin only the space inside the weekly ring. The logo is clipped to a circle
  // (avatar mask) and oversized so it fills that circle edge-to-edge.
  const plateR = spec.dual ? 5.3 : 7.9;
  const plate = document.createElementNS(SVG_NS, "circle");
  plate.setAttribute("class", "plate");
  plate.setAttribute("cx", String(CX));
  plate.setAttribute("cy", String(CY));
  plate.setAttribute("r", String(plateR));
  svg.appendChild(plate);

  let glyphImg = null;
  if (spec.hasGlyph) {
    const clipId = `coin-clip-${coinClipSeq++}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    const clip = document.createElementNS(SVG_NS, "clipPath");
    clip.setAttribute("id", clipId);
    const clipCircle = document.createElementNS(SVG_NS, "circle");
    clipCircle.setAttribute("cx", String(CX));
    clipCircle.setAttribute("cy", String(CY));
    clipCircle.setAttribute("r", String(plateR));
    clip.appendChild(clipCircle);
    defs.appendChild(clip);
    svg.appendChild(defs);

    const zoom = GLYPH_ZOOM_BY_PROVIDER[model.providerKey] || GLYPH_ZOOM;
    const box = plateR * 2 * zoom; // oversize past the clip → crops PNG padding
    const img = document.createElementNS(SVG_NS, "image");
    img.setAttribute("class", "glyph");
    img.setAttribute("x", String(CX - box / 2));
    img.setAttribute("y", String(CY - box / 2));
    img.setAttribute("width", String(box));
    img.setAttribute("height", String(box));
    img.setAttribute("preserveAspectRatio", "xMidYMid slice");
    img.setAttribute("clip-path", `url(#${clipId})`);
    img.setAttribute("href", spec.glyphUrl);
    img.setAttributeNS(XLINK_NS, "xlink:href", spec.glyphUrl);
    svg.appendChild(img);
    glyphImg = img;
  }

  return {
    svg,
    shape: spec.shape,
    outerTrack,
    outerFill,
    innerTrack,
    innerFill,
    glyphImg,
    lastGlyphUrl: spec.glyphUrl,
  };
}

// biome-ignore lint/correctness/noUnusedVariables: invoked directly by quota-ring-renderer unit tests
function buildCoinSvg(model) {
  return buildCoinSvgEntry(model).svg;
}

function removeChildNode(parent, child) {
  if (!child) return;
  if (typeof child.remove === "function") {
    child.remove();
    return;
  }
  if (parent && typeof parent.removeChild === "function") {
    parent.removeChild(child);
    return;
  }
  if (parent && Array.isArray(parent.children)) {
    const idx = parent.children.indexOf(child);
    if (idx >= 0) parent.children.splice(idx, 1);
  }
}

function replaceChildNode(parent, nextChild, prevChild) {
  if (parent && typeof parent.replaceChild === "function") {
    parent.replaceChild(nextChild, prevChild);
    return;
  }
  if (parent && Array.isArray(parent.children)) {
    const idx = parent.children.indexOf(prevChild);
    if (idx >= 0) parent.children[idx] = nextChild;
    else parent.appendChild(nextChild);
  }
}

function patchCoinSvg(entry, model) {
  const spec = describeCoinSvg(model);
  if (spec.shape !== entry.svgEntry.shape) {
    const nextSvgEntry = buildCoinSvgEntry(model);
    replaceChildNode(entry.row, nextSvgEntry.svg, entry.svgEntry.svg);
    entry.svgEntry = nextSvgEntry;
    return;
  }
  const refs = entry.svgEntry;
  applyRingCircleAttrs(refs.outerTrack, spec.outerTrackClass, OUTER_R, OUTER_SW, null);
  if (refs.outerFill && spec.outerFill) {
    applyRingCircleAttrs(
      refs.outerFill,
      spec.outerFill.cls,
      OUTER_R,
      OUTER_SW,
      spec.outerFill.dashFill
    );
  }
  if (refs.innerTrack && spec.innerTrackClass) {
    applyRingCircleAttrs(refs.innerTrack, spec.innerTrackClass, INNER_R, INNER_SW, null);
  }
  if (refs.innerFill && spec.innerFill) {
    applyRingCircleAttrs(
      refs.innerFill,
      spec.innerFill.cls,
      INNER_R,
      INNER_SW,
      spec.innerFill.dashFill
    );
  }
  if (refs.glyphImg && refs.lastGlyphUrl !== spec.glyphUrl) {
    refs.glyphImg.setAttribute("href", spec.glyphUrl);
    refs.glyphImg.setAttributeNS(XLINK_NS, "xlink:href", spec.glyphUrl);
    refs.lastGlyphUrl = spec.glyphUrl;
  }
}

// Mirrored in dashboard-renderer.js; keep money formatting in sync.
function formatBalanceAmount(amount, currency) {
  const symbol = currency === "USD" ? "$" : "¥";
  return symbol + (amount >= 100 ? Math.round(amount).toString() : amount.toFixed(2));
}

function resolveReadoutContent(model) {
  // During a flashback the rolling window borrows the readout back. The rings
  // never change — only which window the digits are reporting — so the alert
  // stays on screen the whole time.
  const shown = model.flashingResting ? model.restingWindow : model.displayWindow;
  let pctText = "—";
  let winText = model.windows[0] ? model.windows[0].label : "";
  let indicator = null;
  if (model.kind === "balance") {
    pctText = formatBalanceAmount(model.balance.amount, model.balance.currency);
    winText = t("quotaRingBalance");
  } else if (shown && shown.reset) {
    pctText = quotaDisplayMode() === "remaining" ? "100%" : "0%";
    winText = t("quotaRingReset");
  } else if (shown) {
    pctText = `${Math.round(quotaDisplayPercent(shown.pct))}%`;
    if (!shown.stale) {
      const sevClass = severityClass(shown.pct);
      const statusApi = globalThis.ClawdStatusIndicator;
      if (
        (sevClass === "sev-warn" || sevClass === "sev-hot") &&
        statusApi &&
        typeof statusApi.quotaSeverityIndicator === "function"
      ) {
        const resolved = statusApi.quotaSeverityIndicator(sevClass);
        if (resolved && resolved.svg) indicator = resolved;
      }
    }
    winText = shown.label;
  }
  return { pctText, winText, indicator };
}

function setPctContent(entry, text, indicator) {
  const { pct } = entry;
  if (
    pct.firstChild &&
    pct.firstChild.nodeType === 3 &&
    typeof pct.firstChild.nodeValue === "string"
  ) {
    if (pct.firstChild.nodeValue !== text) pct.firstChild.nodeValue = text;
  } else {
    pct.textContent = text;
    if (
      entry.severityGlyph &&
      typeof pct.contains === "function" &&
      !pct.contains(entry.severityGlyph)
    ) {
      entry.severityGlyph = null;
      entry.severityKey = null;
    }
  }
  if (indicator && indicator.svg) {
    const nextKey = `${indicator.className}|${indicator.svg}`;
    if (!entry.severityGlyph) {
      const glyph = document.createElement("span");
      glyph.className = `quota-severity-glyph ${indicator.className}`;
      glyph.setAttribute("aria-hidden", "true");
      glyph.innerHTML = indicator.svg;
      pct.appendChild(glyph);
      entry.severityGlyph = glyph;
      entry.severityKey = nextKey;
    } else if (entry.severityKey !== nextKey) {
      entry.severityGlyph.className = `quota-severity-glyph ${indicator.className}`;
      entry.severityGlyph.innerHTML = indicator.svg;
      entry.severityKey = nextKey;
    }
  } else if (entry.severityGlyph) {
    removeChildNode(pct, entry.severityGlyph);
    entry.severityGlyph = null;
    entry.severityKey = null;
  }
}

function patchCoinRow(entry, model, _now = Date.now()) {
  const nextRowClass = `coin-row is-${model.state}`;
  if (entry.row.className !== nextRowClass) entry.row.className = nextRowClass;

  const { pctText, winText, indicator } = resolveReadoutContent(model);
  setPctContent(entry, pctText, indicator);
  if (entry.win.textContent !== winText) entry.win.textContent = winText;

  const footText = readoutFootText(model);
  if (footText) {
    if (!entry.foot) {
      const foot = document.createElement("span");
      foot.className = "source";
      foot.textContent = footText;
      entry.readout.appendChild(foot);
      entry.foot = foot;
    } else if (entry.foot.textContent !== footText) {
      entry.foot.textContent = footText;
    }
  } else if (entry.foot) {
    removeChildNode(entry.readout, entry.foot);
    entry.foot = null;
  }

  const providerLabel =
    model.label || model.providerName || String(model.providerKey || "Quota").replace(/Quota$/, "");
  const labelParts = [providerLabel, pctText, winText].filter(Boolean);
  entry.row.setAttribute("aria-label", labelParts.join(" "));

  patchCoinSvg(entry, model);
}

function createCoinRowEntry(model, _now = Date.now()) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = `coin-row is-${model.state}`;
  row.addEventListener("click", () => window.quotaRingAPI.openDashboard());

  const readout = document.createElement("div");
  readout.className = "readout";
  const pct = document.createElement("span");
  pct.className = "pct";
  const win = document.createElement("span");
  win.className = "win";
  readout.append(pct, win);

  const svgEntry = buildCoinSvgEntry(model);
  const coinSvg = svgEntry.svg;
  coinSvg.setAttribute("aria-hidden", "true");
  row.append(readout, coinSvg);

  const entry = {
    row,
    readout,
    pct,
    win,
    foot: null,
    severityGlyph: null,
    severityKey: null,
    svgEntry,
  };
  patchCoinRow(entry, model, _now);
  return entry;
}

// biome-ignore lint/correctness/noUnusedVariables: invoked directly by quota-ring-renderer unit tests
function buildCoinRow(model, now = Date.now()) {
  return createCoinRowEntry(model, now).row;
}

// The readout's optional third line answers, in priority order:
//   1. "what do the digits mean?" — remaining mode flips the percent's
//      meaning, so whenever it is active the mode word stays on screen.
//   2. "which machine reported this?" — the static source marker, shown only
//      when the mode word above does not need the line.
//
// Deliberately NOT here: the stale age. A draft spelled it out ("1h26m ago")
// so staleness would not ride on row opacity alone, which is an intensity
// channel a glance or any CVD can miss. On a real desktop it was wrong for a
// blunter reason — Codex goes stale 5 minutes after its last reading, so the
// note is on screen during every ordinary gap between runs, i.e. nearly
// always. A permanent footnote is not a warning, it is furniture, and it cost
// a third text line on a 26px coin row to say nothing new. If staleness needs
// a second channel later, it should be one that is silent while normal —
// desaturating the arc, or a dot — not standing text.
function readoutFootText(model) {
  if (model.kind !== "balance" && quotaDisplayMode() === "remaining") {
    return t("quotaRingRemainingWord");
  }
  if (model.sourceMarker) {
    return model.sourceMarker;
  }
  return null;
}

// ── Rolling-window flashback ──
//
// When an alert borrows the headline, the rolling number vanishes — but "what
// did that last run cost me?" is still the question the ring gets opened for.
// Rather than cycling the two forever (permanent motion in the corner of the
// eye, and a glance can land on the wrong half), the rolling number is shown
// only at the moments it is actually being asked about:
//
//   - the cluster becomes visible and the rolling number moved since it was
//     last on screen — i.e. you summoned it right after using some quota;
//   - it is pinned, and the rolling number moves under you.
//
// Both are events, not a timer: an idle desktop never animates. Movement
// includes a window reset (70% -> 1%), which is exactly the kind of change
// worth surfacing.
const FLASH_MS = 1600;
const flashState = new Map(); // coin key -> { lastPct, dirty, until }
let ringVisible = true; // main process tells us; assume visible until told
let flashTimer = null;

// Keyed on the store's sourceKey, never on `host`: host is a display label and
// two trusted remote profiles are explicitly allowed to share one, which would
// otherwise fuse their coins into a single state entry — each overwriting the
// other's lastPct and manufacturing a change on every snapshot. JSON so no
// separator can appear inside a component.
function coinKey(model) {
  return JSON.stringify([model.providerKey, model.sourceKey ?? null]);
}

// A coin only has something to flash back TO when the alert took the headline
// from a different window.
function flashCandidate(model) {
  return model.restingWindow && model.displayWindow && model.restingWindow !== model.displayWindow
    ? model.restingWindow
    : null;
}

function armFlash(entry, now) {
  entry.dirty = false;
  // Do not restart a flash already running: with several runs back to back the
  // readout would otherwise sit on the rolling number indefinitely and the
  // alert would never get its headline back. (A newer value still paints
  // immediately — the snapshot repaints — it just does not extend the window.)
  if (!(entry.until > now)) entry.until = now + FLASH_MS;
}

// Fold the current snapshot into the flash state. Called only where the
// snapshot is actually consumed — never from fingerprint(), which runs every
// tick and must stay free of side effects.
function noteRestingWindows(coins, now) {
  const seen = new Set();
  for (const model of coins) {
    const key = coinKey(model);
    seen.add(key);
    const resting = model.restingWindow;
    const pct = resting && !resting.reset ? resting.pct : null;
    const entry = flashState.get(key);
    if (!entry) {
      // First sighting establishes the baseline; a fresh window (or a rebuilt
      // one after the panel was destroyed) should not flash on arrival.
      flashState.set(key, { lastPct: pct, dirty: false, until: 0 });
      continue;
    }
    if (pct === entry.lastPct) continue;
    entry.lastPct = pct;
    // Record the movement itself, independently of whether an alert happens to
    // hold the headline right now. Gating this on flashCandidate() lost the
    // ordinary case: rolling moves while hidden and healthy, THEN the weekly
    // window crosses the threshold — by the time anyone looks, the rolling
    // number has changed unseen and nothing remembers it.
    entry.dirty = true;
    if (!ringVisible) continue;
    // Visible: either play it now, or note that it is already on screen — the
    // readout IS the rolling window when no alert took it, so there is nothing
    // left to replay later.
    if (flashCandidate(model)) armFlash(entry, now);
    else entry.dirty = false;
  }
  for (const key of [...flashState.keys()]) if (!seen.has(key)) flashState.delete(key);
}

function isFlashing(model, now) {
  const entry = flashState.get(coinKey(model));
  return !!(entry && entry.until > now && flashCandidate(model));
}

// Release whatever was banked while the cluster was hidden. Returns whether
// anything actually fired, so the caller can skip a repaint.
function armPendingFlashes(coins, now) {
  let armed = false;
  for (const model of coins) {
    const entry = flashState.get(coinKey(model));
    if (!entry || !entry.dirty) continue;
    if (flashCandidate(model)) {
      armFlash(entry, now);
      armed = true;
    } else {
      // No alert holds the headline any more, so the rolling number is already
      // what the reader sees. Clear the debt rather than keeping it — otherwise
      // the next alert would open with a replay of a change the reader has
      // been looking at the whole time.
      entry.dirty = false;
    }
  }
  return armed;
}

// Fire at the EARLIEST pending expiry, not a fixed FLASH_MS from now: a second
// coin flashing later would otherwise push the timer out and leave the first
// one's handback to the 1s tick, stretching a 1.6s flash toward 2.6s.
function scheduleFlashEnd(now) {
  let earliest = Infinity;
  for (const entry of flashState.values()) {
    if (entry.until > now && entry.until < earliest) earliest = entry.until;
  }
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = null;
  if (!Number.isFinite(earliest)) return;
  flashTimer = setTimeout(
    () => {
      flashTimer = null;
      const endNow = Date.now();
      const coins = collectCoins(endNow);
      render(coins, endNow);
      // Another coin may still be mid-flash with a later expiry.
      scheduleFlashEnd(endNow);
    },
    Math.max(0, earliest - now) + 30
  );
}

// Digest of everything time or snapshot flips (bucket expiry, source staleness,
// layout side, language, glyph, balance), so both snapshot arrival and the 1s
// tick can skip DOM work when nothing rendered changed.
let lastFingerprint = "";
const coinRows = new Map(); // coinKey -> { row, readout, pct, win, foot, severityGlyph, severityKey, svgEntry }
let renderedKeys = [];
let tickTimer = null;

function startTickTimer() {
  if (tickTimer != null || !ringVisible) return;
  tickTimer = setInterval(tick, 1000);
}

function stopTickTimer() {
  if (tickTimer == null) return;
  if (typeof clearInterval === "function") clearInterval(tickTimer);
  tickTimer = null;
}

function fingerprint(coins, now) {
  let list = coins;
  let ts = now;
  if (!Array.isArray(coins)) {
    ts = typeof coins === "number" ? coins : Date.now();
    list = collectCoins(ts);
  }
  const digest = list
    .map((m) => {
      const windows = m.windows
        .map((w) => {
          const resetIn =
            Number.isFinite(w.resetAt) && w.resetAt > ts ? Math.ceil((w.resetAt - ts) / 60000) : 0;
          const staleAge =
            w.stale && Number.isFinite(w.seenAt) ? Math.floor((ts - w.seenAt) / 60000) : 0;
          return `${w.ring}:${w.field}:${w.pct}:${w.label || ""}:${w.reset ? 1 : 0}:${resetIn}:${w.stale ? 1 : 0}:${staleAge}`;
        })
        .join(",");
      const balanceDigest = m.balance
        ? `${m.balance.amount}:${m.balance.baseline}:${m.balance.currency}`
        : "";
      // Include the flash so the 1s tick can repaint when one expires, as a
      // backstop for the precise timer. (It cannot recover a panel that was
      // destroyed and rebuilt mid-flash — that takes the whole Map with it.)
      return `${m.providerKey}:${m.sourceKey ?? ""}:${m.sourceMarker || ""}:${m.host || ""}:${m.glyphUrl || ""}:${balanceDigest}:${m.state}:${isFlashing(m, ts) ? 1 : 0}:${windows}`;
    })
    .join("|");
  const side = payload.side === "right" ? "right" : "left";
  const lang = payload.lang || "";
  return `${quotaDisplayMode()}|${side}|${lang}|${digest}`;
}

function render(coins, now = Date.now(), nextFingerprint) {
  const list = Array.isArray(coins) ? coins : collectCoins(now);
  lastFingerprint = typeof nextFingerprint === "string" ? nextFingerprint : fingerprint(list, now);
  const nextClusterClass = `cluster side-${payload.side === "right" ? "right" : "left"}`;
  if (clusterEl.className !== nextClusterClass) clusterEl.className = nextClusterClass;

  const nextKeys = [];
  const nextKeySet = new Set();
  for (const model of list) {
    const key = coinKey(model);
    nextKeys.push(key);
    nextKeySet.add(key);
    model.flashingResting = isFlashing(model, now);
    const existing = coinRows.get(key);
    if (existing) {
      patchCoinRow(existing, model, now);
    } else {
      coinRows.set(key, createCoinRowEntry(model, now));
    }
  }

  for (const [key, entry] of coinRows) {
    if (!nextKeySet.has(key)) {
      removeChildNode(clusterEl, entry.row);
      coinRows.delete(key);
    }
  }

  const orderChanged =
    nextKeys.length !== renderedKeys.length ||
    nextKeys.some((key, idx) => key !== renderedKeys[idx]);
  if (orderChanged) {
    for (let i = 0; i < nextKeys.length; i++) {
      const row = coinRows.get(nextKeys[i]).row;
      const currentAtI = clusterEl.children[i];
      if (currentAtI !== row) {
        if (typeof clusterEl.insertBefore === "function") {
          clusterEl.insertBefore(row, currentAtI || null);
        } else {
          clusterEl.replaceChildren(...nextKeys.map((k) => coinRows.get(k).row));
          break;
        }
      }
    }
    renderedKeys = nextKeys;
  }
}

function tick() {
  const now = Date.now();
  const coins = collectCoins(now);
  const nextFingerprint = fingerprint(coins, now);
  if (nextFingerprint !== lastFingerprint) render(coins, now, nextFingerprint);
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

async function init() {
  window.quotaRingAPI.onLangChange((next) => {
    if (next) payload = { ...payload, translations: next.translations || {}, lang: next.lang };
    syncDocumentLang(payload && payload.lang);
    lastFingerprint = "";
    render();
  });
  window.quotaRingAPI.onSnapshot((next) => {
    payload = {
      accountQuota: Array.isArray(next && next.accountQuota) ? next.accountQuota : [],
      quotaAgentIcons: (next && next.quotaAgentIcons) || {},
      displayMode: next && next.displayMode === "remaining" ? "remaining" : "used",
      hiddenQuotaProviders: Array.isArray(next && next.hiddenQuotaProviders)
        ? next.hiddenQuotaProviders
        : [],
      shownQuotaProviders: Array.isArray(next && next.shownQuotaProviders)
        ? next.shownQuotaProviders
        : null,
      side: next && next.side === "right" ? "right" : "left",
      translations: payload.translations,
      lang: payload.lang,
    };
    const now = Date.now();
    const coins = collectCoins(now);
    noteRestingWindows(coins, now);
    if (coins.some((model) => isFlashing(model, now))) scheduleFlashEnd(now);
    const nextFingerprint = fingerprint(coins, now);
    if (nextFingerprint === lastFingerprint) return;
    render(coins, now, nextFingerprint);
  });

  // Visibility comes from the main process rather than the Page Visibility API:
  // an Electron window that is merely hidden does not reliably flip
  // document.visibilityState, and a pinned cluster never hides at all.
  if (typeof window.quotaRingAPI.onVisibility === "function") {
    window.quotaRingAPI.onVisibility((visible) => {
      const wasVisible = ringVisible;
      ringVisible = visible !== false;
      if (!ringVisible) {
        stopTickTimer();
        return;
      }
      startTickTimer();
      if (wasVisible) return;
      const now = Date.now();
      const coins = collectCoins(now);
      const armed = armPendingFlashes(coins, now);
      if (armed) scheduleFlashEnd(now);
      const nextFingerprint = fingerprint(coins, now);
      if (armed || nextFingerprint !== lastFingerprint) {
        render(coins, now, nextFingerprint);
      }
    });
  }

  const i18n = await window.quotaRingAPI.getI18n();
  if (i18n) payload = { ...payload, translations: i18n.translations || {}, lang: i18n.lang };
  syncDocumentLang(payload && payload.lang);
  // Establish the baseline before the first paint so a cold start never opens
  // on a flashback.
  const now = Date.now();
  const initialCoins = collectCoins(now);
  noteRestingWindows(initialCoins, now);
  render(initialCoins, now);
  if (ringVisible) startTickTimer();
}

init().catch((err) => {
  clusterEl.textContent = err && err.message ? err.message : String(err);
});
