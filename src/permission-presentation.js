// src/permission-presentation.js — Permission bubble layout, presentation reconciliation, and window creation

const path = require("path");
const { scaleHeight, applyZoomToWindow } = require("./text-scale");
const { selectOverflowRepresentatives } = require("./permission-overflow-model");
const { MAC_TOPMOST_LEVEL } = require("./topmost-runtime");
const { claudeProfileLabelFor } = require("../hooks/claude-config-dirs");
const { isOpencodeFamilyEntry, getFamilyConfig } = require("../agents/opencode-family");
const { isNativeQuestionNotify } = require("./passive-notify-entry");
const { isValidInteraction } = require("./permission-automation-policy");

const FOLLOW_PREFERENCES = new Set(["auto", "left", "right"]);
const FIXED_CORNERS = new Set(["top-left", "top-right", "bottom-left", "bottom-right"]);

function normalizeFollowPreference(value) {
  return FOLLOW_PREFERENCES.has(value) ? value : "auto";
}

function normalizeFixedCorner(value) {
  return FIXED_CORNERS.has(value) ? value : "bottom-right";
}

function isUsableRect(rect) {
  return !!(
    rect &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    rect.width > 0 &&
    Number.isFinite(rect.height) &&
    rect.height > 0
  );
}

function rectsIntersect(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function normalizeAvoidRects(avoidRects) {
  return Array.isArray(avoidRects) ? avoidRects.filter(isUsableRect) : [];
}

function stackBoundsFromTop(bubbleHeights, x, yTop, width, gap) {
  const bounds = new Array(bubbleHeights.length);
  let y = yTop;
  for (let i = 0; i < bubbleHeights.length; i++) {
    const height = bubbleHeights[i];
    bounds[i] = { x, y, width, height };
    y += height + gap;
  }
  return bounds;
}

function alignVariableBubbleBounds(bounds, bubbleSizes, options) {
  if (
    !Array.isArray(bounds) ||
    !Array.isArray(bubbleSizes) ||
    bounds.length !== bubbleSizes.length
  ) {
    return bounds;
  }
  const maxWidth = Math.max(...bubbleSizes.map((size) => size.width));
  const first = bounds[0];
  let alignment = "right";
  if (options.followPet && options.hitRect) {
    const hitLeft = Math.round(options.hitRect.left);
    const hitRight = Math.round(options.hitRect.right);
    const fallbackRight = options.workArea.x + options.workArea.width - maxWidth - options.margin;
    if (first.x === hitRight) alignment = "left";
    else if (first.x + maxWidth === hitLeft) alignment = "right";
    else if (first.x === fallbackRight) alignment = "right";
    else alignment = "center";
  } else {
    alignment = normalizeFixedCorner(options.fixedCorner).endsWith("left") ? "left" : "right";
  }

  const result = bounds.map((bound, index) => {
    const size = bubbleSizes[index];
    let x = bound.x;
    if (alignment === "right") x += maxWidth - size.width;
    else if (alignment === "center") x += Math.round((maxWidth - size.width) / 2);
    return { x, y: bound.y, width: size.width, height: size.height };
  });

  const expandedIndex = Number.isInteger(options.expandedIndex) ? options.expandedIndex : -1;
  const expanded = result[expandedIndex];
  if (!expanded) return result;
  const minTop = options.workArea.y + options.margin;
  const maxBottom = options.workArea.y + options.workArea.height - options.margin;
  let shiftY = 0;
  if (expanded.y < minTop) shiftY = minTop - expanded.y;
  if (expanded.y + expanded.height + shiftY > maxBottom) {
    shiftY += maxBottom - (expanded.y + expanded.height + shiftY);
  }
  if (shiftY !== 0) {
    for (const bound of result) bound.y += shiftY;
  }
  return result;
}

function findNonOverlappingStackTop({
  x,
  width,
  totalHeight,
  idealTop,
  workArea,
  margin,
  gap,
  avoidRects,
}) {
  const minTop = workArea.y + margin;
  const maxTop = workArea.y + workArea.height - margin - totalHeight;
  const rects = normalizeAvoidRects(avoidRects);
  if (maxTop < minTop) {
    const overflowRect = { x, y: minTop, width, height: totalHeight };
    return rects.some((rect) => rectsIntersect(overflowRect, rect)) ? null : minTop;
  }

  const clampedIdeal = Math.max(minTop, Math.min(idealTop, maxTop));
  const candidates = new Set([clampedIdeal, minTop, maxTop]);
  for (const rect of rects) {
    if (x >= rect.x + rect.width || x + width <= rect.x) continue;
    candidates.add(rect.y - gap - totalHeight);
    candidates.add(rect.y + rect.height + gap);
  }

  return [...candidates]
    .filter((candidate) => Number.isFinite(candidate) && candidate >= minTop && candidate <= maxTop)
    .sort((a, b) => Math.abs(a - idealTop) - Math.abs(b - idealTop) || a - b)
    .find((candidate) => {
      const stackRect = { x, y: candidate, width, height: totalHeight };
      return !rects.some((rect) => rectsIntersect(stackRect, rect));
    });
}

function findDownwardStackTop({ x, width, totalHeight, idealTop, workArea, gap, avoidRects }) {
  const minTop = workArea.y;
  const maxTop = workArea.y + workArea.height - totalHeight;
  if (maxTop < minTop || idealTop > maxTop) return null;
  let y = Math.max(minTop, idealTop);
  const rects = normalizeAvoidRects(avoidRects);

  for (let pass = 0; pass <= rects.length; pass++) {
    const stackRect = { x, y, width, height: totalHeight };
    const collisions = rects.filter((rect) => rectsIntersect(stackRect, rect));
    if (collisions.length === 0) return y;
    y = Math.max(y, ...collisions.map((rect) => rect.y + rect.height + gap));
    if (y > maxTop) return null;
  }
  return null;
}

function buildCornerStackBounds({
  corner,
  allowCollisionFallback,
  bubbleHeights,
  bw,
  totalH,
  margin,
  gap,
  wa,
  avoidRects,
}) {
  const normalizedCorner = normalizeFixedCorner(corner);
  const left = normalizedCorner.endsWith("left");
  const top = normalizedCorner.startsWith("top");
  const x = left ? wa.x + margin : wa.x + wa.width - bw - margin;
  const minTop = wa.y + margin;
  const bottomTop = wa.y + wa.height - margin - totalH;
  const idealTop = top || bottomTop < minTop ? minTop : bottomTop;
  const yTop = findNonOverlappingStackTop({
    x,
    width: bw,
    totalHeight: totalH,
    idealTop,
    workArea: wa,
    margin,
    gap,
    avoidRects,
  });
  if (yTop !== undefined && yTop !== null) {
    return stackBoundsFromTop(bubbleHeights, x, yTop, bw, gap);
  }
  return allowCollisionFallback ? stackBoundsFromTop(bubbleHeights, x, idealTop, bw, gap) : null;
}

function computeFollowPetStackBounds({
  followPreference,
  bubbleHeights,
  bw,
  totalH,
  margin,
  gap,
  wa,
  hitRect,
  hudReservedOffset,
  avoidRects,
}) {
  const hitBottom = Math.round(hitRect.bottom);
  const hitLeft = Math.round(hitRect.left);
  const hitRight = Math.round(hitRect.right);
  const hitCx = Math.round((hitRect.left + hitRect.right) / 2);
  const hitCy = Math.round((hitRect.top + hitRect.bottom) / 2);
  const reserve = Math.max(0, Number(hudReservedOffset) || 0);
  const spaceRight = wa.x + wa.width - hitRight;
  const spaceLeft = hitLeft - wa.x;
  const sideOrder = spaceRight >= spaceLeft ? ["right", "left"] : ["left", "right"];
  const preference = normalizeFollowPreference(followPreference);
  const candidateOrder =
    preference === "left"
      ? ["left", "below", "right"]
      : preference === "right"
        ? ["right", "below", "left"]
        : ["below", ...sideOrder];

  const tryBelow = () => {
    const x = Math.max(wa.x, Math.min(hitCx - Math.round(bw / 2), wa.x + wa.width - bw));
    const yTop = findDownwardStackTop({
      x,
      width: bw,
      totalHeight: totalH,
      idealTop: hitBottom + reserve,
      workArea: wa,
      gap,
      avoidRects,
    });
    if (yTop === undefined || yTop === null) return null;
    return stackBoundsFromTop(bubbleHeights, x, yTop, bw, gap);
  };

  const trySide = (side) => {
    if (side === "right" && spaceRight < bw) return null;
    if (side === "left" && spaceLeft < bw) return null;
    const x = side === "right" ? hitRight : hitLeft - bw;
    const idealTop = hitCy - Math.round(totalH / 2);
    const yTop = findNonOverlappingStackTop({
      x,
      width: bw,
      totalHeight: totalH,
      idealTop,
      workArea: wa,
      margin,
      gap,
      avoidRects,
    });
    return yTop === undefined || yTop === null
      ? null
      : stackBoundsFromTop(bubbleHeights, x, yTop, bw, gap);
  };

  for (const candidate of candidateOrder) {
    const result = candidate === "below" ? tryBelow() : trySide(candidate);
    if (result) return result;
  }
  return buildCornerStackBounds({
    corner: "bottom-right",
    allowCollisionFallback: true,
    bubbleHeights,
    bw,
    totalH,
    margin,
    gap,
    wa,
    avoidRects,
  });
}

// Pure layout calculator for the permission bubble stack. Returns one bounds
// object per height in oldest→newest order. Follow placement uses an ordered
// preference with safe fallback; fixed placement anchors to one work-area
// corner. Across every branch, the oldest request remains visually highest.
function computeBubbleStackLayout({
  followPet,
  followPreference = "auto",
  fixedCorner = "bottom-right",
  bubbleHeights,
  bubbleWidth: bw,
  margin,
  gap,
  workArea: wa,
  hitRect,
  hudReservedOffset = 0,
  avoidRects = [],
  bubbleSizes = null,
  expandedIndex = -1,
}) {
  if (Array.isArray(bubbleSizes)) {
    const sizes = bubbleSizes.map((size) => ({
      width: Math.max(1, Math.round(Number(size && size.width) || 0)),
      height: Math.max(1, Math.round(Number(size && size.height) || 0)),
    }));
    if (sizes.length === 0) return [];
    const maxWidth = Math.max(...sizes.map((size) => size.width));
    const uniformBounds = computeBubbleStackLayout({
      followPet,
      followPreference,
      fixedCorner,
      bubbleHeights: sizes.map((size) => size.height),
      bubbleWidth: maxWidth,
      margin,
      gap,
      workArea: wa,
      hitRect,
      hudReservedOffset,
      avoidRects,
    });
    return alignVariableBubbleBounds(uniformBounds, sizes, {
      followPet,
      fixedCorner,
      hitRect,
      expandedIndex,
      workArea: wa,
      margin,
    });
  }
  const N = bubbleHeights.length;
  if (N === 0) return [];

  // totalH = sum of heights + (N-1) gaps. The previous in-place loop in
  // repositionBubbles added a gap after every bubble (N gaps total), which
  // over-counted by one gap and slightly skewed both the below/side cutoff
  // and the side vertical centering. Fixed here.
  let totalH = 0;
  for (let i = 0; i < N; i++) {
    totalH += bubbleHeights[i];
    if (i < N - 1) totalH += gap;
  }

  if (followPet && hitRect) {
    return computeFollowPetStackBounds({
      followPreference,
      bubbleHeights,
      bw,
      totalH,
      margin,
      gap,
      wa,
      hitRect,
      hudReservedOffset,
      avoidRects,
    });
  }

  return buildCornerStackBounds({
    corner: fixedCorner,
    allowCollisionFallback: true,
    bubbleHeights,
    bw,
    totalH,
    margin,
    gap,
    wa,
    avoidRects,
  });
}

function trimOverflowRepresentativesToFit(state, entries, visibleEntries, hiddenEntries, geometry) {
  const { isProtectedOverflowEntry, computePresentationLayout } = state.overflow;
  let overflowLayout = computePresentationLayout(visibleEntries, geometry, { includeQueue: true });
  // Recomputing an expanded budget may grow the selected card. Only move
  // in the reducing direction: remove newest non-protected reps until the
  // fixed launcher fits; never feed the new budget back into another
  // expansion/selection loop.
  while (!overflowLayout.safe) {
    let removableIndex = -1;
    for (let index = visibleEntries.length - 1; index >= 0; index -= 1) {
      if (!isProtectedOverflowEntry(visibleEntries[index])) {
        removableIndex = index;
        break;
      }
    }
    if (removableIndex === -1) break;
    visibleEntries = visibleEntries.filter((_entry, index) => index !== removableIndex);
    const visibleIds = new Set(visibleEntries.map((entry) => entry.uiEntryId));
    hiddenEntries = entries.filter((entry) => !visibleIds.has(entry.uiEntryId));
    overflowLayout = computePresentationLayout(visibleEntries, geometry, { includeQueue: true });
  }
  return { visibleEntries, hiddenEntries, overflowLayout };
}

function rollbackUnsafeOverflowExpandedBudgets(
  state,
  entries,
  updatedExpandedBudgets,
  expandedBudgetSnapshots,
  preliminaryNormalLayout,
  previousPresentationMode,
  geometry,
  reason
) {
  const { overflowPresentation, permLog } = state;
  const { applyNormalPresentation } = state.overflow;
  const { syncPermissionShortcuts } = state.hotkeys;
  for (const entry of updatedExpandedBudgets) {
    const snapshot = expandedBudgetSnapshots.get(entry);
    if (!snapshot) continue;
    entry.expandedHeightBudget = snapshot.expandedHeightBudget;
    entry.expandedBudgetKey = snapshot.expandedBudgetKey;
    entry.expandedHeightBudgetMeasured = snapshot.expandedHeightBudgetMeasured;
    entry.measurementEpoch = snapshot.measurementEpoch;
  }
  // A committed overflow already owns real windows, so leave it exactly
  // as presented. First overflow from normal mode has no previous bounds
  // for a newly created window: apply the already-computed crowded normal
  // stack so every request remains positioned and visible, but publish no
  // queue revision.
  if (previousPresentationMode === "normal") {
    applyNormalPresentation(entries, preliminaryNormalLayout, geometry);
  } else {
    overflowPresentation.mode = previousPresentationMode;
  }
  permLog(`permission overflow candidate unsafe after launcher cap (${reason})`);
  syncPermissionShortcuts();
}

function applyFallbackOverflowPresentation(state, entries, geometry) {
  const { overflowPresentation } = state;
  const {
    collectSlackRemeasureCandidates,
    ensureExpandedBudgets,
    computePresentationLayout,
    applyRequestPresentation,
    requestSlackRemeasureForNewlyVisible,
    hideQueueWindow,
  } = state.overflow;
  const { syncPermissionShortcuts } = state.hotkeys;
  const allIds = new Set(entries.map((entry) => entry.uiEntryId));
  const slackRemeasureCandidates = collectSlackRemeasureCandidates(entries);
  ensureExpandedBudgets(entries, geometry);
  const fallbackLayout = computePresentationLayout(entries, geometry);
  overflowPresentation.visibleEntryIds = allIds;
  applyRequestPresentation(entries, fallbackLayout, geometry, { visibleEntryIds: allIds });
  requestSlackRemeasureForNewlyVisible(slackRemeasureCandidates);
  hideQueueWindow();
  syncPermissionShortcuts();
}

function reconcileOverflowPresentationPass(
  state,
  entries,
  geometry,
  preliminaryNormalLayout,
  reason
) {
  const { overflowPresentation, sendPermissionPresentation } = state;
  const {
    computePresentationLayout,
    isProtectedOverflowEntry,
    ensureExpandedBudgets,
    isLiveBrowserWindow,
    prepareQueueCommit,
    applyCommittedOverflowPresentation,
  } = state.overflow;
  const { syncPermissionShortcuts } = state.hotkeys;

  const previousPresentationMode = overflowPresentation.mode;
  overflowPresentation.mode = "overflow";
  const canFitWithLauncher = (candidateEntries) =>
    computePresentationLayout(candidateEntries, geometry, {
      includeQueue: true,
      // Representative admission must respect the protected card's frozen
      // size. The launcher cap belongs only to the final chosen set;
      // otherwise each optional representative can make itself fit by
      // squeezing the expanded owner toward 1px.
      capExpandedForLauncher: false,
    }).safe;
  const selected = selectOverflowRepresentatives(entries, {
    selectedBySession: overflowPresentation.selectedEntryBySession,
    selectedGlobalEntryId: overflowPresentation.selectedGlobalEntryId,
    isProtected: isProtectedOverflowEntry,
    canFit: canFitWithLauncher,
  });
  const expandedBudgetSnapshots = new Map();
  for (const entry of selected.visibleEntries) {
    if (!entry || entry.expanded !== true) continue;
    expandedBudgetSnapshots.set(entry, {
      expandedHeightBudget: entry.expandedHeightBudget,
      expandedBudgetKey: entry.expandedBudgetKey,
      expandedHeightBudgetMeasured: entry.expandedHeightBudgetMeasured,
      measurementEpoch: entry.measurementEpoch,
    });
  }
  const updatedExpandedBudgets = ensureExpandedBudgets(selected.visibleEntries, geometry, {
    // Selection is still speculative until the final geometry guard. Do
    // not expose an epoch/payload from a representative set we may reject.
    sendPresentation: false,
  });
  const { visibleEntries, hiddenEntries, overflowLayout } = trimOverflowRepresentativesToFit(
    state,
    entries,
    selected.visibleEntries,
    selected.hiddenEntries,
    geometry
  );

  const hasExpandedRepresentative = visibleEntries.some((entry) => entry.expanded === true);
  if (!overflowLayout.safe && hasExpandedRepresentative) {
    rollbackUnsafeOverflowExpandedBudgets(
      state,
      entries,
      updatedExpandedBudgets,
      expandedBudgetSnapshots,
      preliminaryNormalLayout,
      previousPresentationMode,
      geometry,
      reason
    );
    return;
  }

  for (const entry of updatedExpandedBudgets) sendPermissionPresentation(entry);

  if (
    hiddenEntries.length === 0 ||
    (overflowPresentation.queueAttemptedInOverflowEpisode &&
      !isLiveBrowserWindow(overflowPresentation.queueWindow))
  ) {
    applyFallbackOverflowPresentation(state, entries, geometry);
    return;
  }

  prepareQueueCommit(
    entries,
    visibleEntries,
    hiddenEntries,
    overflowPresentation.queueDrawerOpen
      ? computePresentationLayout([], geometry, { includeQueue: true, drawerOpen: true })
          .queueBounds
      : overflowLayout.queueBounds,
    geometry
  );
  applyCommittedOverflowPresentation(entries, geometry);
  syncPermissionShortcuts();
}

function runReconcilePermissionPresentation(state, reason = "geometry") {
  const { ctx, overflowPresentation, permLog } = state;
  const { OVERFLOW_EXIT_SLACK_BASE } = state.constants;
  const {
    createPresentationGeometry,
    getLocalPresentationEntries,
    cleanupOverflowSelections,
    applyRequestPresentation,
    destroyQueueWindow,
    computePresentationLayout,
    ensureExpandedBudgets,
    applyNormalPresentation,
  } = state.overflow;
  const { syncPermissionShortcuts } = state.hotkeys;

  if (overflowPresentation.reconciling) {
    overflowPresentation.reconcileAgain = true;
    return;
  }
  overflowPresentation.reconciling = true;
  try {
    do {
      overflowPresentation.reconcileAgain = false;
      const geometry = createPresentationGeometry();
      if (!geometry) break;
      const entries = getLocalPresentationEntries();
      cleanupOverflowSelections();

      if (entries.length === 0) {
        applyRequestPresentation([], null, geometry, { visibleEntryIds: new Set() });
        overflowPresentation.visibleEntryIds = new Set();
        overflowPresentation.mode = "normal";
        destroyQueueWindow({ resetEpisode: true });
        syncPermissionShortcuts();
        continue;
      }

      const preliminaryNormalLayout = computePresentationLayout(entries, geometry);
      const exitSlack = scaleHeight(OVERFLOW_EXIT_SLACK_BASE, geometry.scale);
      const normalHasExitSlack =
        preliminaryNormalLayout.stackHeight + exitSlack <=
        geometry.workArea.height - geometry.margin * 2;
      let normalSafe =
        preliminaryNormalLayout.safe &&
        (overflowPresentation.mode !== "overflow" || normalHasExitSlack);
      let normalLayout = preliminaryNormalLayout;
      if (normalSafe) {
        ensureExpandedBudgets(entries, geometry);
        normalLayout = computePresentationLayout(entries, geometry);
        normalSafe =
          normalLayout.safe &&
          (overflowPresentation.mode !== "overflow" ||
            normalLayout.stackHeight + exitSlack <= geometry.workArea.height - geometry.margin * 2);
      }

      if (normalSafe) {
        applyNormalPresentation(entries, normalLayout, geometry);
        syncPermissionShortcuts();
        continue;
      }

      reconcileOverflowPresentationPass(state, entries, geometry, preliminaryNormalLayout, reason);
    } while (overflowPresentation.reconcileAgain);
  } catch (err) {
    permLog(
      `permission presentation reconcile failed (${reason}): ${err && err.message ? err.message : err}`
    );
    throw err;
  } finally {
    overflowPresentation.reconciling = false;
  }
  if (typeof ctx.reapplyMacVisibility === "function") {
    try {
      ctx.reapplyMacVisibility();
    } catch {}
  }
}

function createPermissionBubbleWindow(state, permEntry, needsTextInput) {
  const { ctx, BrowserWindow, isMac, isLinux, clampBubbleHeight } = state;
  const { LINUX_WINDOW_TYPE } = state.constants;
  const { createPresentationGeometry, getTextScale, estimateBubbleHeight, getBubbleWidth } =
    state.overflow;
  const canOfferSessionTrust =
    typeof ctx.canOfferSessionTrust === "function" && ctx.canOfferSessionTrust(permEntry) === true;
  const sugCount = (permEntry.suggestions || []).length + (canOfferSessionTrust ? 1 : 0);
  const initialGeometry = createPresentationGeometry();
  const wa = initialGeometry && initialGeometry.workArea;
  const scale = initialGeometry ? initialGeometry.scale : getTextScale();
  const bh = clampBubbleHeight(scaleHeight(estimateBubbleHeight(sugCount), scale), wa && wa.height);
  // Provisional bounds stay hidden until presentation applies a valid layout.
  // Renderer measurements refine that first layout afterwards.
  const pos = { x: 0, y: 0, width: getBubbleWidth(scale, wa), height: bh };

  return new BrowserWindow({
    width: pos.width,
    height: pos.height,
    x: pos.x,
    y: pos.y,
    show: false, // Fix lost focus
    frame: false,
    transparent: true,
    alwaysOnTop: !isMac,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    ...(isLinux ? { type: LINUX_WINDOW_TYPE } : {}),
    ...(isMac ? { type: "panel", acceptFirstMouse: true } : {}),
    // Elicitation needs keyboard focus for the Other/textarea input path.
    // Permission prompts need focusable: true on macOS to receive clicks,
    // while acceptFirstMouse lets the first click hit the inactive panel.
    // ExitPlanMode needs keyboard focus for the "Tell Claude what to change"
    // textarea feedback path on other platforms.
    focusable: isMac ? true : needsTextInput,
    webPreferences: {
      preload: path.join(__dirname, "preload-bubble.js"),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
}

function attachPermissionBubbleLifecycle(state, permEntry, bub, reconcilePermissionPresentation) {
  const {
    pendingPermissions,
    permissionBubbleWindows,
    syncPermissionBubbleContent,
    resolutionOptions,
    handleBubbleRendererGone,
    handlePermissionBubbleFailure,
  } = state;
  const { createPresentationGeometry, repositionDependentBubbles } = state.overflow;
  const { mobilePermissionLog, markMobilePermissionPresented } = state.mobile;
  const { resolvePermissionEntry } = state.decisionResolver;

  bub.webContents.once("did-finish-load", () => {
    if (pendingPermissions.indexOf(permEntry) === -1 || permEntry.bubble !== bub) return;
    permEntry.bubbleReady = true;
    // Explicit even though same-origin propagation usually covers it — a
    // stale partition-persisted factor must never win over prefs.
    const geometry = createPresentationGeometry();
    if (geometry) applyZoomToWindow(bub, geometry.scale);
    let contentSent = false;
    try {
      contentSent = syncPermissionBubbleContent(permEntry) === true;
    } catch {
      // Observation must never turn a renderer-send failure into a permission
      // decision or fallback. The existing request remains pending.
      mobilePermissionLog("mobile permission presentation sync failed");
    }
    if (contentSent) markMobilePermissionPresented(permEntry, bub);
    // Loading provides another natural placement attempt if the owner or a
    // native bounds write was temporarily unavailable during creation.
    reconcilePermissionPresentation("bubble-ready");
    // Arrival never steals focus. Eligible Ask cards may already be visually
    // expanded, but controls receive focus only after an explicit local or
    // queue action.
  });

  bub.on("closed", () => {
    permissionBubbleWindows.delete(bub);
    const idx = pendingPermissions.indexOf(permEntry);
    if (idx !== -1) {
      // Codex + Qwen + Copilot + ZCode + DSH can hand no-decision back to
      // their native flow. opencode-family entries do the same: OpenCode v2
      // answers 204 on its blocking evaluate hook so the native ask UI takes
      // over, while OpenCode v1 / MiMo silently drop the request so their
      // built-in terminal or Desktop prompt wins. Hermes has no native
      // permission UI, so its opt-in plugin gate treats this as a retryable
      // block. In every case we avoid fabricating a user denial.
      // Claude Code / CodeBuddy still get an explicit deny for this user-close
      // action.
      const behavior =
        permEntry.isCodex ||
        permEntry.isQwenCode ||
        permEntry.isCopilotCli ||
        permEntry.isHermes ||
        permEntry.isZcode ||
        permEntry.isDsh ||
        isOpencodeFamilyEntry(permEntry)
          ? "no-decision"
          : "deny";
      resolvePermissionEntry(
        permEntry,
        behavior,
        "Bubble window closed by user",
        behavior === "deny"
          ? resolutionOptions("resolved", true)
          : resolutionOptions("handed_to_terminal", false)
      );
    }
    repositionDependentBubbles();
  });

  function failPermissionBubble(reason) {
    if (
      permEntry._bubbleFatalHandled ||
      pendingPermissions.indexOf(permEntry) === -1 ||
      permEntry.bubble !== bub
    ) {
      return false;
    }
    handleBubbleRendererGone(bub);
    return handlePermissionBubbleFailure(permEntry, reason);
  }

  // Loading or renderer failure must release the blocking hook. Returning
  // no-decision lets agents with a native approval flow take over and avoids
  // fabricating either an allow or a deny.
  bub.webContents.once("did-fail-load", (_event, errorCode, errorDescription) => {
    failPermissionBubble(
      `Permission bubble failed to load (${errorCode || "unknown"}: ${errorDescription || "unknown error"})`
    );
  });
  bub.webContents.on("render-process-gone", (_event, details) => {
    const reason = details && details.reason ? details.reason : "unknown";
    failPermissionBubble(`Permission bubble renderer exited (${reason})`);
  });

  return failPermissionBubble;
}

function finalizeCreatedPermissionBubble(state, permEntry, bub, reconcilePermissionPresentation) {
  const {
    ctx,
    isMac,
    overflowPresentation,
    positionedPermissionWindows,
    deferMacFloatingVisibility,
    armPermissionAutoCloseTimer,
  } = state;
  const { isLiveBrowserWindow, isEntryCutOffByPet, repositionDependentBubbles } = state.overflow;
  const { syncPermissionShortcuts } = state.hotkeys;
  reconcilePermissionPresentation("bubble-created");
  // Keep creation transactional. Later reconciles tolerate an individual
  // request window refusing to show so they cannot interrupt another
  // request's decision response; this first show must still throw into the
  // partial-create rollback or the new request would have no UI at all.
  const queueAlreadyRepresentsPending =
    overflowPresentation.mode === "overflow" &&
    overflowPresentation.queuePresentedRevision > 0 &&
    isLiveBrowserWindow(overflowPresentation.queueWindow);
  if (
    !queueAlreadyRepresentsPending &&
    !isEntryCutOffByPet(permEntry) &&
    positionedPermissionWindows.has(bub) &&
    (typeof bub.isVisible !== "function" || !bub.isVisible()) &&
    typeof bub.showInactive === "function"
  ) {
    bub.showInactive();
  }
  repositionDependentBubbles();
  // macOS: defer full visibility restoration to avoid activating Clawd
  if (isMac) deferMacFloatingVisibility(ctx, bub);
  else ctx.reapplyMacVisibility();

  ctx.guardAlwaysOnTop(bub);
  syncPermissionShortcuts();
  armPermissionAutoCloseTimer(permEntry);
}

function rollbackCreatedPermissionBubble(state, permEntry, bub, autoExpansionRollback) {
  const { permissionBubbleWindows, clearExpandedPermissionEntryIf } = state;
  try {
    bub.removeAllListeners("closed");
  } catch {}
  try {
    bub.destroy();
  } catch {}
  permissionBubbleWindows.delete(bub);
  permEntry.bubble = null;
  if (autoExpansionRollback) {
    permEntry.expanded = autoExpansionRollback.expanded;
    permEntry.expandedHeightBudget = autoExpansionRollback.expandedHeightBudget;
    permEntry.expandedBudgetKey = autoExpansionRollback.expandedBudgetKey;
    permEntry.expandedHeightBudgetMeasured = autoExpansionRollback.expandedHeightBudgetMeasured;
    clearExpandedPermissionEntryIf(permEntry);
  }
}

function loadPermissionBubbleDocument(bub, failPermissionBubble) {
  try {
    const loadResult = bub.loadFile(path.join(__dirname, "bubble.html"));
    if (loadResult && typeof loadResult.catch === "function") {
      loadResult.catch((err) => {
        failPermissionBubble(
          `Permission bubble failed to load: ${err && err.message ? err.message : String(err)}`
        );
      });
    }
    return false;
  } catch (err) {
    return failPermissionBubble(
      `Permission bubble failed to load: ${err && err.message ? err.message : String(err)}`
    );
  }
}

function runShowPermissionBubble(state, permEntry, reconcilePermissionPresentation) {
  const {
    isMac,
    isWin,
    permLog,
    resolutionOptions,
    permissionBubbleWindows,
    sendPermissionPresentation,
    markMacTextInputBubble,
  } = state;
  const { WIN_TOPMOST_LEVEL } = state.constants;
  const { maybeAutoApprovePermission } = state.automation;
  const { queueCodexRemoteFallbackForEntry } = state.passive;
  const { resolvePermissionEntry } = state.decisionResolver;
  const { ensureBubblePresentationState, ensurePermissionUiIdentity, tryAutoExpandAskOnArrival } =
    state.overflow;

  // Auto-pilot: if enabled, approve immediately and never render a bubble.
  if (maybeAutoApprovePermission(permEntry)) return;
  // Claimed only for automation (see wouldAutoAllowPermission). If settings
  // changed since the route asked, give the request back to Codex.
  if (permEntry.codexAutomationClaim === true) {
    permLog(
      `codex automation claim no longer applies -> no decision, native prompt fallback (tool=${permEntry.toolName})`
    );
    queueCodexRemoteFallbackForEntry(permEntry);
    resolvePermissionEntry(
      permEntry,
      "no-decision",
      "Automation no longer applies",
      resolutionOptions("cancelled", false)
    );
    return;
  }
  ensureBubblePresentationState(permEntry);
  ensurePermissionUiIdentity(permEntry);

  const interactionCapabilities = isValidInteraction(permEntry.interaction)
    ? permEntry.interaction.capabilities
    : {};
  const needsTextInput =
    interactionCapabilities.answerQuestions === true ||
    interactionCapabilities.planFeedback === true;

  const bub = createPermissionBubbleWindow(state, permEntry, needsTextInput);

  // Partial-create rollback: a synchronous throw after the BrowserWindow
  // exists must not orphan a live window with registered close handlers.
  let autoExpansionRollback = null;
  try {
    permEntry.bubble = bub;
    permissionBubbleWindows.add(bub);
    permEntry.bubbleReady = false;
    markMacTextInputBubble(bub, needsTextInput);
    if (isWin) bub.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);

    const failPermissionBubble = attachPermissionBubbleLifecycle(
      state,
      permEntry,
      bub,
      reconcilePermissionPresentation
    );
    if (loadPermissionBubbleDocument(bub, failPermissionBubble)) return;

    // macOS: set alwaysOnTop BEFORE showInactive to prevent bubble from sinking.
    if (isMac) bub.setAlwaysOnTop(true, MAC_TOPMOST_LEVEL);

    const preArrivalExpansion = {
      expanded: permEntry.expanded,
      expandedHeightBudget: permEntry.expandedHeightBudget,
      expandedBudgetKey: permEntry.expandedBudgetKey,
      expandedHeightBudgetMeasured: permEntry.expandedHeightBudgetMeasured,
    };
    if (tryAutoExpandAskOnArrival(permEntry)) {
      autoExpansionRollback = preArrivalExpansion;
      sendPermissionPresentation(permEntry);
    }
    finalizeCreatedPermissionBubble(state, permEntry, bub, reconcilePermissionPresentation);
  } catch (createErr) {
    rollbackCreatedPermissionBubble(state, permEntry, bub, autoExpansionRollback);
    throw createErr;
  }
}

function buildPermissionBubbleAgentFlags(state, permEntry) {
  const { canFocusNativeQuestion, buildPermissionBubbleCodexDisplayFields } = state;
  return {
    // opencode-family provenance for the renderer, which has no registry
    // access: presence of familyAgentId selects the family render branch;
    // familyDisplayName templates the blanket-always tooltip (plan §3.5).
    familyAgentId: isOpencodeFamilyEntry(permEntry) ? permEntry.agentId : null,
    familyDisplayName: isOpencodeFamilyEntry(permEntry)
      ? (getFamilyConfig(permEntry.agentId) || {}).displayName || permEntry.agentId
      : null,
    // v2 family entries keep their "always" rule inside the host's background
    // service (plugin memory), not the CLI process, so the blanket-always
    // tooltip must not tell the user a terminal restart revokes it.
    familyV2: permEntry.isOpencodeV2 === true,
    isAntigravity: permEntry.isAntigravity || false,
    ...buildPermissionBubbleCodexDisplayFields(permEntry),
    isCodexSubagent: permEntry.isCodex === true && permEntry.codexSessionRole === "subagent",
    codexAgentNickname: permEntry.codexAgentNickname || null,
    isCodexUserInputNotify: permEntry.isCodexUserInputNotify || false,
    isKiroDesktopNotify: permEntry.isKiroDesktopNotify === true,
    codexUserInputCallId: permEntry.codexUserInputCallId || null,
    // #1326: Claude Desktop's end-of-turn question box, rendered with the same
    // read-only native-question card as Codex request_user_input.
    isClaudeTurnAskNotify: permEntry.isClaudeTurnAskNotify || false,
    turnAskAgentId: permEntry.isClaudeTurnAskNotify ? permEntry.agentId || "claude-code" : null,
    turnAskKind: permEntry.turnAskKind || null,
    turnAskAgentName: permEntry.turnAskAgentName || null,
    turnAskInOrca: permEntry.turnAskInOrca === true,
    isRemote: !!permEntry.host,
    nativeQuestionFocusUnavailable:
      isNativeQuestionNotify(permEntry) && !canFocusNativeQuestion(permEntry),
    // Hermes must NOT get the regular go-to-terminal fallback: its opt-in
    // permission gate has no native approval prompt to hand back to. A 204 is
    // converted into a retryable block by the plugin. Clarify elicitation is
    // different and can hand control to Hermes' native clarification UI.
    isHermes: permEntry.isHermes || false,
    // ZCode question cards map "Go to terminal" to deny-and-focus too: the
    // bubble action must hand the question back to ZCode's native prompt
    // (no-decision), never wire an explicit deny for a question (#1264).
    isZcode: permEntry.isZcode || false,
    // DSH has a downstream native web answerer. Its first-release bubble must
    // not render Go to Terminal because that action has no decision meaning.
    isDsh: permEntry.isDsh || false,
    // Display-only detail for the passive Kimi notify card: the real tool
    // name plus the whitelisted tool_input subset let the renderer reuse the
    // standard cue path (formatDetail) while the card stays dismiss-only.
    kimiToolName: permEntry.kimiToolName || null,
    kimiToolInput: permEntry.kimiToolInput || null,
    familyAlways: permEntry.familyAlwaysCandidates || [],
    familyPatterns: permEntry.familyPatterns || [],
  };
}

function runBuildPermissionBubblePayload(state, permEntry) {
  const { ctx } = state;
  const { ensureBubblePresentationState } = state.overflow;
  const { reviewIsWhyThisIsPending, reminderIsWhyThisIsPending } = state.automation;
  ensureBubblePresentationState(permEntry);
  const sess = ctx.sessions.get(permEntry.sessionId);
  const sessionFolder = sess && sess.cwd ? path.basename(sess.cwd) : null;
  const sessionProfileLabel =
    sess &&
    sess.agentId === "claude-code" &&
    !sess.host &&
    !sess.wslDistro &&
    typeof ctx.getClaudeConfigDirs === "function"
      ? claudeProfileLabelFor(sess.claudeConfigDir || null, ctx.getClaudeConfigDirs())
      : "";
  const sessionShortId = permEntry.sessionId ? String(permEntry.sessionId).slice(-3) : null;
  const reviewIsReason = reviewIsWhyThisIsPending(permEntry);
  return {
    toolName: permEntry.toolName,
    toolInput: permEntry.toolInput,
    // Why this card exists, when it exists because the reminder held it. Null
    // for every other card -- including one whose command the display hint
    // badges anyway. The badge says "this looks destructive"; this says
    // "automation would have allowed this and Clawd stopped for you".
    reminderTag: reminderIsWhyThisIsPending(permEntry) ? permEntry.permissionReminder.tag : null,
    // The external review command's reason for the same badge. `reviewNote`
    // is the command's last stdout line, already bounded and control-stripped
    // in the main process. `reviewWarning` is exit code 2's "worth a closer
    // look" bit; the renderer shows it as an extra clause on the badge.
    reviewTag: reviewIsReason ? "external-review" : null,
    reviewNote:
      reviewIsReason &&
      permEntry.permissionReview &&
      typeof permEntry.permissionReview.note === "string"
        ? permEntry.permissionReview.note
        : null,
    reviewWarning:
      reviewIsReason && permEntry.permissionReview && permEntry.permissionReview.warning === true,
    detailText: typeof permEntry.detailText === "string" ? permEntry.detailText : null,
    detailTruncated: permEntry.detailTruncated === true,
    elicitationDetailInput: permEntry.elicitationDetailInput || null,
    presentation: {
      expanded: permEntry.expanded === true,
      measurementEpoch: permEntry.measurementEpoch,
    },
    suggestions: permEntry.suggestions || [],
    canOfferSessionTrust:
      typeof ctx.canOfferSessionTrust === "function" &&
      ctx.canOfferSessionTrust(permEntry) === true,
    sessionTrustError:
      typeof permEntry.sessionTrustError === "string" ? permEntry.sessionTrustError : null,
    lang: ctx.lang,
    interaction: isValidInteraction(permEntry.interaction) ? permEntry.interaction : null,
    isElicitation: permEntry.isElicitation || false,
    isFamilyQuestion: permEntry.isFamilyQuestion === true,
    questionAwaitingDelivery: permEntry.questionAwaitingDelivery === true,
    questionDeliveryUnconfirmed: permEntry.questionDeliveryUnconfirmed === true,
    ...buildPermissionBubbleAgentFlags(state, permEntry),
    sessionFolder,
    sessionProfileLabel: sessionProfileLabel || null,
    sessionShortId,
  };
}

function createPermissionPresentation(state) {
  function reconcilePermissionPresentation(reason = "geometry") {
    return runReconcilePermissionPresentation(state, reason);
  }
  function showPermissionBubble(permEntry) {
    return runShowPermissionBubble(state, permEntry, reconcilePermissionPresentation);
  }
  function buildPermissionBubblePayload(permEntry) {
    return runBuildPermissionBubblePayload(state, permEntry);
  }
  return {
    reconcilePermissionPresentation,
    showPermissionBubble,
    buildPermissionBubblePayload,
  };
}

module.exports = {
  isUsableRect,
  rectsIntersect,
  normalizeAvoidRects,
  computeBubbleStackLayout,
  createPermissionPresentation,
};
