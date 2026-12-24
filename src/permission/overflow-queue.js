// src/permission/overflow-queue.js — Permission overflow queue, presentation geometry, and surface visibility

const path = require("path");
const { keepOutOfTaskbar } = require("../taskbar");
const { clampTextScale, scaleWidth, scaleHeight, applyZoomToWindow } = require("../text-scale");
const { formatDetail, truncate, parseMcpToolName } = require("../bubble-format");
const { getPermissionSessionKey, groupPermissionEntries } = require("../permission-overflow-model");
const { MAC_TOPMOST_LEVEL } = require("../topmost-runtime");
const { isPassiveNotifyEntry } = require("../passive-notify-entry");
const { INTERACTION_INTENT, isValidInteraction } = require("../permission-automation-policy");
const {
  isUsableRect,
  rectsIntersect,
  normalizeAvoidRects,
  computeBubbleStackLayout,
} = require("../permission-presentation");

const QUEUE_COMMIT_TIMEOUT_MS = 1500;

function collectVisibleWindowBounds(windows) {
  const bounds = [];
  for (const bubble of windows || []) {
    if (!bubble || bubble.isDestroyed()) continue;
    if (typeof bubble.isVisible === "function" && !bubble.isVisible()) continue;
    if (typeof bubble.getBounds !== "function") continue;
    try {
      const rect = bubble.getBounds();
      if (rect && rect.width > 0 && rect.height > 0) bounds.push(rect);
    } catch {}
  }
  return bounds;
}

function isLiveBrowserWindow(win) {
  if (!win) return false;
  try {
    return typeof win.isDestroyed !== "function" || !win.isDestroyed();
  } catch {
    return false;
  }
}

function areBubbleBoundsSafe(bounds, workArea, avoidRects = []) {
  if (!Array.isArray(bounds) || !isUsableRect(workArea)) return false;
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;
  const rects = normalizeAvoidRects(avoidRects);
  return bounds.every(
    (rect) =>
      isUsableRect(rect) &&
      rect.x >= workArea.x &&
      rect.y >= workArea.y &&
      rect.x + rect.width <= right &&
      rect.y + rect.height <= bottom &&
      !rects.some((avoidRect) => rectsIntersect(rect, avoidRect))
  );
}

function stackHeightForSizes(sizes, gap) {
  if (!Array.isArray(sizes) || sizes.length === 0) return 0;
  return (
    sizes.reduce((sum, size) => sum + Math.max(0, Number(size && size.height) || 0), 0) +
    Math.max(0, sizes.length - 1) * Math.max(0, Number(gap) || 0)
  );
}

function computeQueueCommitDeadline(existingDeadline, now, timeoutMs = QUEUE_COMMIT_TIMEOUT_MS) {
  const existing = Number(existingDeadline);
  if (Number.isFinite(existing) && existing > 0) return existing;
  const startedAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const timeout = Math.max(1, Number(timeoutMs) || QUEUE_COMMIT_TIMEOUT_MS);
  return startedAt + timeout;
}

function queueAgentLabel(entry) {
  const id = String((entry && entry.agentId) || "claude-code");
  const labels = {
    "claude-code": "Claude Code",
    codebuddy: "CodeBuddy",
    codex: "Codex",
    "qwen-code": "Qwen Code",
    zcode: "ZCode",
    "copilot-cli": "Copilot CLI",
    hermes: "Hermes",
    "deepseek-harness": "DeepSeek Harness",
  };
  return labels[id] || id;
}

function createOverflowQueue(state) {
  const {
    ctx,
    BrowserWindow,
    isMac,
    isWin,
    isLinux,
    pendingPermissions,
    permissionBubbleWindows,
    positionedPermissionWindows,
    overflowPresentation,
    constants: {
      WIN_TOPMOST_LEVEL,
      LINUX_WINDOW_TYPE,
      BUBBLE_BASE_WIDTH,
      BUBBLE_EXPANDED_BASE_WIDTH,
      BUBBLE_EXPANDED_PREFERRED_HEIGHT,
      BUBBLE_EXPANDED_WORK_AREA_RATIO,
      BUBBLE_EXPANDED_CHROME_FALLBACK,
      BUBBLE_EXPANDED_DETAIL_LINE_FALLBACK,
      BUBBLE_EXPANDED_MIN_DETAIL_LINES,
      BUBBLE_MAX_WORK_AREA_WIDTH_RATIO,
      QUEUE_COMPACT_BASE_HEIGHT,
      QUEUE_DRAWER_PREFERRED_HEIGHT,
      QUEUE_SUMMARY_MAX,
    },
    clampBubbleHeight,
    permLog,
  } = state;

  function repositionDependentBubbles() {
    if (typeof ctx.repositionUpdateBubble === "function") {
      try {
        ctx.repositionUpdateBubble();
      } catch {}
    }
    if (typeof ctx.repositionSessionHud === "function") {
      try {
        ctx.repositionSessionHud();
      } catch {}
    }
  }

  function getVisibleBubbleBounds() {
    const windows = [...permissionBubbleWindows];
    if (isLiveBrowserWindow(overflowPresentation.queueWindow)) {
      windows.push(overflowPresentation.queueWindow);
    }
    return collectVisibleWindowBounds(windows);
  }

  function getPermissionPresentationWindows() {
    const windows = [];
    for (const bubble of permissionBubbleWindows) {
      if (!isLiveBrowserWindow(bubble)) continue;
      try {
        if (typeof bubble.isVisible !== "function" || bubble.isVisible()) windows.push(bubble);
      } catch {}
    }
    const queueWindow = overflowPresentation.queueWindow;
    if (isLiveBrowserWindow(queueWindow)) {
      try {
        if (typeof queueWindow.isVisible !== "function" || queueWindow.isVisible()) {
          windows.push(queueWindow);
        }
      } catch {}
    }
    return windows;
  }

  function hasVisiblePermissionBubbles() {
    return getPermissionPresentationWindows().length > 0;
  }

  function estimateBubbleHeight(sugCount) {
    return 200 + (sugCount || 0) * 37;
  }

  function getTextScale(workArea) {
    return clampTextScale(typeof ctx.getTextScale === "function" ? ctx.getTextScale(workArea) : 1);
  }

  function getBubbleWidth(scale, workArea) {
    const scaled = scaleWidth(BUBBLE_BASE_WIDTH, scale);
    const waWidth = Math.floor(Number(workArea && workArea.width) || 0);
    if (waWidth <= 0) return scaled;
    return Math.min(scaled, Math.floor(waWidth * BUBBLE_MAX_WORK_AREA_WIDTH_RATIO));
  }

  function getExpandedBubbleWidth(scale, workArea) {
    const scaled = scaleWidth(BUBBLE_EXPANDED_BASE_WIDTH, scale);
    const waWidth = Math.floor(Number(workArea && workArea.width) || 0);
    if (waWidth <= 0) return scaled;
    return Math.min(scaled, Math.floor(waWidth * BUBBLE_MAX_WORK_AREA_WIDTH_RATIO));
  }

  function ensureBubblePresentationState(perm) {
    if (!perm || typeof perm !== "object") return;
    if (!Number.isInteger(perm.measurementEpoch) || perm.measurementEpoch < 0) {
      perm.measurementEpoch = 0;
    }
    if (perm.expanded !== true) perm.expanded = false;
    if (perm.compositionActive !== true) perm.compositionActive = false;
  }

  function getCompactBubbleHeight(perm, scale, workArea) {
    return clampBubbleHeight(
      scaleHeight(
        perm.compactMeasuredHeight ||
          perm.measuredHeight ||
          estimateBubbleHeight((perm.suggestions || []).length),
        scale
      ),
      workArea.height
    );
  }

  function computeExpandedHeightBudget(perm, scale, workArea, margin, gap, siblingEntries = null) {
    const sourceEntries = Array.isArray(siblingEntries)
      ? siblingEntries
      : pendingPermissions.filter((entry) => !entry.remoteOnly);
    const otherEntries = sourceEntries.filter((entry) => entry !== perm && !entry.remoteOnly);
    const compactSiblingHeight = otherEntries.reduce(
      (sum, entry) => sum + getCompactBubbleHeight(entry, scale, workArea),
      0
    );
    const stackGaps = Math.max(0, sourceEntries.length - 1) * gap;
    const preferred = Math.min(
      scaleHeight(BUBBLE_EXPANDED_PREFERRED_HEIGHT, scale),
      Math.floor(workArea.height * BUBBLE_EXPANDED_WORK_AREA_RATIO)
    );
    const chromeHeight = scaleHeight(
      perm.expandedChromeHeight || BUBBLE_EXPANDED_CHROME_FALLBACK,
      scale
    );
    const detailLineHeight = scaleHeight(
      perm.expandedDetailLineHeight || BUBBLE_EXPANDED_DETAIL_LINE_FALLBACK,
      scale
    );
    const readableFloor = chromeHeight + detailLineHeight * BUBBLE_EXPANDED_MIN_DETAIL_LINES;
    const stackBudget = workArea.height - margin * 2 - compactSiblingHeight - stackGaps;
    const workAreaCap = Math.max(1, workArea.height - margin * 2);
    return Math.min(workAreaCap, Math.max(readableFloor, Math.min(preferred, stackBudget)));
  }

  function getExpandedBudgetKey(workArea, scale) {
    return [workArea.x, workArea.y, workArea.width, workArea.height, scale].join(":");
  }

  function getAnchorWorkArea(petBounds) {
    const bounds = petBounds || ctx.getPetWindowBounds();
    if (typeof ctx.getBubbleWorkArea === "function") {
      return ctx.getBubbleWorkArea(!!ctx.bubbleFollowPet, bounds);
    }
    const cx = bounds.x + bounds.width / 2;
    const cy = bounds.y + bounds.height / 2;
    return ctx.getNearestWorkArea(cx, cy);
  }

  function getHudAvoidRects() {
    if (typeof ctx.getSessionHudBounds !== "function") return [];
    try {
      const bounds = ctx.getSessionHudBounds();
      return Array.isArray(bounds) ? bounds : bounds ? [bounds] : [];
    } catch {
      return [];
    }
  }

  function ensurePermissionUiIdentity(entry) {
    if (!entry || typeof entry !== "object") return;
    if (!Number.isInteger(entry.uiOrdinal) || entry.uiOrdinal <= 0) {
      entry.uiOrdinal = overflowPresentation.nextEntryOrdinal;
      overflowPresentation.nextEntryOrdinal += 1;
    }
    if (typeof entry.uiEntryId !== "string" || !entry.uiEntryId) {
      entry.uiEntryId = `permission-${entry.uiOrdinal}`;
    }
  }

  function isEntryCutOffByPet(entry) {
    if (overflowPresentation.fullscreenSuppressed) return true;
    return !!(
      overflowPresentation.petHidden &&
      Number.isInteger(overflowPresentation.petHiddenCutoffOrdinal) &&
      Number(entry && entry.uiOrdinal) <= overflowPresentation.petHiddenCutoffOrdinal
    );
  }

  function getLocalPresentationEntries() {
    const entries = [];
    for (const entry of pendingPermissions) {
      if (!entry || entry.remoteOnly) continue;
      ensurePermissionUiIdentity(entry);
      if (!isLiveBrowserWindow(entry.bubble) || isEntryCutOffByPet(entry)) continue;
      entries.push(entry);
    }
    return entries.sort((a, b) => a.uiOrdinal - b.uiOrdinal);
  }

  function createPresentationGeometry() {
    if (!ctx.win || ctx.win.isDestroyed()) return null;
    const petBounds = ctx.getPetWindowBounds();
    if (!isUsableRect(petBounds)) return null;
    const workArea = getAnchorWorkArea(petBounds);
    if (!isUsableRect(workArea)) return null;
    const scale = getTextScale(workArea);
    const margin = Math.round(8 * scale);
    const gap = Math.round(6 * scale);
    const hudAvoidRects = getHudAvoidRects();
    return {
      petBounds,
      workArea,
      scale,
      margin,
      gap,
      compactWidth: getBubbleWidth(scale, workArea),
      expandedWidth: getExpandedBubbleWidth(scale, workArea),
      hitRect: ctx.bubbleFollowPet ? ctx.getHitRectScreen(petBounds) : null,
      hudAvoidRects,
      hudReservedOffset:
        hudAvoidRects.length === 0 && typeof ctx.getHudReservedOffset === "function"
          ? ctx.getHudReservedOffset()
          : 0,
    };
  }

  function ensureExpandedBudgets(entries, geometry, options = {}) {
    const budgetKey = getExpandedBudgetKey(geometry.workArea, geometry.scale);
    const updatedEntries = [];
    for (const entry of entries) {
      ensureBubblePresentationState(entry);
      if (!entry.expanded) continue;
      if (entry.expandedHeightBudget && entry.expandedBudgetKey === budgetKey) continue;
      const hadFrozenBudget = !!(entry.expandedHeightBudget && entry.expandedBudgetKey);
      entry.expandedHeightBudget = computeExpandedHeightBudget(
        entry,
        geometry.scale,
        geometry.workArea,
        geometry.margin,
        geometry.gap,
        entries
      );
      entry.expandedBudgetKey = budgetKey;
      entry.expandedHeightBudgetMeasured = false;
      if (hadFrozenBudget) entry.measurementEpoch += 1;
      updatedEntries.push(entry);
      if (options.sendPresentation !== false) state.sendPermissionPresentation(entry);
    }
    return updatedEntries;
  }

  function getPresentationEntrySize(entry, geometry) {
    ensureBubblePresentationState(entry);
    if (!entry.expanded) {
      return {
        width: geometry.compactWidth,
        height: getCompactBubbleHeight(entry, geometry.scale, geometry.workArea),
      };
    }
    const workAreaCap = Math.max(1, geometry.workArea.height - geometry.margin * 2);
    const budget = Math.min(
      entry.expandedHeightBudget || scaleHeight(BUBBLE_EXPANDED_PREFERRED_HEIGHT, geometry.scale),
      workAreaCap
    );
    const natural = scaleHeight(
      entry.expandedMeasuredHeight || BUBBLE_EXPANDED_PREFERRED_HEIGHT,
      geometry.scale
    );
    return {
      width: geometry.expandedWidth,
      height: Math.max(1, Math.min(natural, budget)),
    };
  }

  function getQueueCompactSize(geometry) {
    return {
      width: geometry.compactWidth,
      height: clampBubbleHeight(
        scaleHeight(QUEUE_COMPACT_BASE_HEIGHT, geometry.scale),
        geometry.workArea.height
      ),
    };
  }

  function getQueueDrawerSize(geometry) {
    const workAreaCap = Math.max(1, geometry.workArea.height - geometry.margin * 2);
    const naturalCss =
      overflowPresentation.queueDrawerMeasuredHeight || QUEUE_DRAWER_PREFERRED_HEIGHT;
    return {
      width: geometry.expandedWidth,
      height: Math.max(1, Math.min(scaleHeight(naturalCss, geometry.scale), workAreaCap)),
    };
  }

  function computePresentationLayout(entries, geometry, options = {}) {
    const requestEntries = Array.isArray(entries) ? entries : [];
    const sizes = requestEntries.map((entry) => getPresentationEntrySize(entry, geometry));
    const includeQueue = options.includeQueue === true;
    const expandedIndex = requestEntries.findIndex((entry) => entry.expanded === true);
    if (includeQueue) {
      const queueSize = options.drawerOpen
        ? getQueueDrawerSize(geometry)
        : getQueueCompactSize(geometry);
      if (expandedIndex >= 0 && options.capExpandedForLauncher !== false) {
        const otherRequestHeight = sizes.reduce(
          (sum, size, index) =>
            index === expandedIndex ? sum : sum + Math.max(0, Number(size && size.height) || 0),
          0
        );
        const availableExpandedHeight =
          geometry.workArea.height -
          geometry.margin * 2 -
          queueSize.height -
          otherRequestHeight -
          geometry.gap * requestEntries.length;
        sizes[expandedIndex] = {
          ...sizes[expandedIndex],
          height: Math.min(
            sizes[expandedIndex].height,
            Math.max(1, Math.floor(availableExpandedHeight))
          ),
        };
      }
      sizes.push(queueSize);
    }
    const bounds = computeBubbleStackLayout({
      followPet: !!ctx.bubbleFollowPet,
      followPreference: ctx.bubbleFollowPreference,
      fixedCorner: ctx.bubbleFixedCorner,
      bubbleHeights: sizes.map((size) => size.height),
      bubbleWidth: geometry.compactWidth,
      bubbleSizes: sizes,
      expandedIndex,
      margin: geometry.margin,
      gap: geometry.gap,
      workArea: geometry.workArea,
      hitRect: geometry.hitRect,
      hudReservedOffset: geometry.hudReservedOffset,
      avoidRects: geometry.hudAvoidRects,
    });
    const entryBounds = new Map();
    for (let index = 0; index < requestEntries.length; index += 1) {
      entryBounds.set(requestEntries[index].uiEntryId, bounds[index]);
    }
    return {
      sizes,
      bounds,
      entryBounds,
      queueBounds: includeQueue ? bounds[bounds.length - 1] : null,
      safe: areBubbleBoundsSafe(bounds, geometry.workArea, geometry.hudAvoidRects),
      stackHeight: stackHeightForSizes(sizes, geometry.gap),
    };
  }

  function queueEntryKind(entry) {
    if (isPassiveNotifyEntry(entry)) return "passive";
    const interaction = isValidInteraction(entry && entry.interaction) ? entry.interaction : null;
    const capabilities = interaction ? interaction.capabilities : {};
    if (capabilities.answerQuestions === true) return "ask";
    if (interaction && interaction.intent === INTERACTION_INTENT.PLAN_REVIEW) return "plan";
    if (!interaction || capabilities.allowDeny !== true) return "native";
    return "permission";
  }

  function tryAutoExpandAskOnArrival(entry) {
    ensureBubblePresentationState(entry);
    if (
      entry.expanded ||
      queueEntryKind(entry) !== "ask" ||
      state.expandedPermissionEntry !== null ||
      overflowPresentation.mode !== "normal" ||
      overflowPresentation.queuePendingCommit !== null
    ) {
      return false;
    }

    const geometry = createPresentationGeometry();
    if (!geometry) return false;
    const entries = getLocalPresentationEntries();
    if (!entries.includes(entry)) return false;

    const previousBudget = entry.expandedHeightBudget;
    const previousBudgetKey = entry.expandedBudgetKey;
    const previousBudgetMeasured = entry.expandedHeightBudgetMeasured;
    entry.expanded = true;
    entry.expandedHeightBudget = computeExpandedHeightBudget(
      entry,
      geometry.scale,
      geometry.workArea,
      geometry.margin,
      geometry.gap,
      entries
    );
    entry.expandedBudgetKey = getExpandedBudgetKey(geometry.workArea, geometry.scale);
    entry.expandedHeightBudgetMeasured = false;

    const layout = computePresentationLayout(entries, geometry);
    if (!layout.safe) {
      entry.expanded = false;
      entry.expandedHeightBudget = previousBudget;
      entry.expandedBudgetKey = previousBudgetKey;
      entry.expandedHeightBudgetMeasured = previousBudgetMeasured;
      return false;
    }

    state.expandedPermissionEntry = entry;
    return true;
  }

  function compactQueueSummary(entry) {
    try {
      const detailInput = entry && entry.elicitationDetailInput;
      const questions =
        detailInput && Array.isArray(detailInput.questions)
          ? detailInput.questions
          : entry && entry.toolInput && Array.isArray(entry.toolInput.questions)
            ? entry.toolInput.questions
            : [];
      if (questions[0] && typeof questions[0].question === "string") {
        return truncate(questions[0].question.replace(/\s+/g, " ").trim(), QUEUE_SUMMARY_MAX);
      }
      if (entry && typeof entry.detailText === "string" && entry.detailText.trim()) {
        return truncate(entry.detailText.replace(/\s+/g, " ").trim(), QUEUE_SUMMARY_MAX);
      }
      const toolName = entry && entry.kimiToolName ? entry.kimiToolName : entry && entry.toolName;
      const toolInput =
        entry && entry.kimiToolInput ? entry.kimiToolInput : entry && entry.toolInput;
      return truncate(
        String(
          formatDetail(toolName, toolInput, { isAntigravity: !!(entry && entry.isAntigravity) }) ||
            ""
        )
          .replace(/\s+/g, " ")
          .trim(),
        QUEUE_SUMMARY_MAX
      );
    } catch {
      return "";
    }
  }

  function queueToolLabel(entry) {
    const raw = String((entry && (entry.kimiToolName || entry.toolName)) || "Request");
    const parsed = parseMcpToolName(raw);
    return truncate(parsed ? parsed.display : raw, 80);
  }

  function queueSessionLabel(entry) {
    const session =
      ctx.sessions && typeof ctx.sessions.get === "function"
        ? ctx.sessions.get(entry && entry.sessionId)
        : null;
    const folder = state.remote.basenameForDisplay(
      (session && session.cwd) || (entry && entry.cwd) || ""
    );
    if (folder) return truncate(folder, 80);
    const id = String((entry && entry.sessionId) || "");
    return id ? `#${id.slice(-3)}` : "";
  }

  function isSwitchingLocked() {
    return pendingPermissions.some((entry) => entry && entry.compositionActive === true);
  }

  function isProtectedOverflowEntry(entry) {
    return !!(
      entry &&
      (entry.expanded === true ||
        entry.compositionActive === true ||
        entry.textInputActive === true ||
        entry.uiEntryId === overflowPresentation.selectedGlobalEntryId)
    );
  }

  function buildQueuePayload(entries, visibleEntryIds) {
    const visible = visibleEntryIds instanceof Set ? visibleEntryIds : new Set();
    const groups = groupPermissionEntries(entries);
    const sessions = groups.map((group) => {
      const first = group.entries[0];
      return {
        sessionKey: group.sessionKey,
        agentLabel: queueAgentLabel(first),
        sessionLabel: queueSessionLabel(first),
        entries: group.entries.map((entry) => {
          const kind = queueEntryKind(entry);
          return {
            uiEntryId: entry.uiEntryId,
            kind,
            toolLabel: queueToolLabel(entry),
            summary: compactQueueSummary(entry),
            action: kind === "ask" ? "answer" : kind === "plan" ? "view-plan" : "view",
            visible: visible.has(entry.uiEntryId),
            selected: entry.uiEntryId === overflowPresentation.selectedGlobalEntryId,
          };
        }),
      };
    });
    return {
      lang: ctx.lang,
      drawerOpen: overflowPresentation.queueDrawerOpen,
      switchingLocked: isSwitchingLocked(),
      hiddenCount: Math.max(0, entries.length - visible.size),
      totalCount: entries.length,
      sessions,
    };
  }

  function clearQueueCommitTimer() {
    if (overflowPresentation.queueCommitDeadlineTimer) {
      clearTimeout(overflowPresentation.queueCommitDeadlineTimer);
      overflowPresentation.queueCommitDeadlineTimer = null;
    }
  }

  function clearHiddenEditingFlags(entry) {
    if (!entry) return;
    entry.textInputActive = false;
    const bubble = entry.bubble;
    if (!isLiveBrowserWindow(bubble)) return;
    try {
      delete bubble.__clawdMacImeEditing;
    } catch {}
  }

  function setRequestWindowVisible(entry, visible, bounds, geometry) {
    const bubble = entry && entry.bubble;
    if (!isLiveBrowserWindow(bubble)) return;
    if (visible) {
      if (!bubble.__clawdMacImeEditing) {
        positionedPermissionWindows.delete(bubble);
        if (!geometry || !isUsableRect(bounds)) return;
        try {
          bubble.setBounds(bounds);
          positionedPermissionWindows.add(bubble);
        } catch {
          return;
        }
      } else if (!positionedPermissionWindows.has(bubble)) {
        return;
      }
      try {
        applyZoomToWindow(bubble, geometry.scale);
      } catch {}
      try {
        if (isWin) bubble.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
        if (isMac && !bubble.__clawdMacImeEditing) bubble.setAlwaysOnTop(true, MAC_TOPMOST_LEVEL);
      } catch {}
      const needsShow = typeof bubble.isVisible !== "function" || !bubble.isVisible();
      if (needsShow && typeof bubble.showInactive === "function") {
        try {
          bubble.showInactive();
        } catch {}
      }
      keepOutOfTaskbar(bubble);
      return;
    }
    if (entry.compositionActive === true && !isEntryCutOffByPet(entry)) return;
    if (isEntryCutOffByPet(entry)) entry.compositionActive = false;
    clearHiddenEditingFlags(entry);
    try {
      if (typeof bubble.isVisible !== "function" || bubble.isVisible()) bubble.hide();
    } catch {}
  }

  function applyRequestPresentation(entries, layout, geometry, options = {}) {
    const entryMap = new Map((entries || []).map((entry) => [entry.uiEntryId, entry]));
    const desiredVisibleIds =
      options.visibleEntryIds instanceof Set ? options.visibleEntryIds : new Set();
    const hideAll = options.hideAll === true;
    for (const entry of pendingPermissions) {
      if (!entry || entry.remoteOnly || !isLiveBrowserWindow(entry.bubble)) continue;
      const displayable = entryMap.has(entry.uiEntryId);
      const visible = displayable && !hideAll && desiredVisibleIds.has(entry.uiEntryId);
      const bounds = layout && layout.entryBounds ? layout.entryBounds.get(entry.uiEntryId) : null;
      setRequestWindowVisible(entry, visible, bounds, geometry);
    }
  }

  function collectSlackRemeasureCandidates(entries) {
    const candidates = [];
    for (const entry of entries || []) {
      if (!entry || entry._slackPermissionAnnounced === true || entry.bubbleReady !== true)
        continue;
      const bubble = entry.bubble;
      if (!isLiveBrowserWindow(bubble) || typeof bubble.isVisible !== "function") continue;
      try {
        if (!bubble.isVisible()) candidates.push(entry);
      } catch {}
    }
    return candidates;
  }

  function requestSlackRemeasureForNewlyVisible(candidates) {
    for (const entry of candidates || []) {
      if (!pendingPermissions.includes(entry) || entry._slackPermissionAnnounced === true) continue;
      const bubble = entry.bubble;
      if (!isLiveBrowserWindow(bubble)) continue;
      try {
        if (typeof bubble.isVisible === "function" && !bubble.isVisible()) continue;
      } catch {
        continue;
      }
      state.sendPermissionPresentation(entry);
    }
  }

  function showQueueWindow(bounds, geometry, options = {}) {
    const queueWindow = overflowPresentation.queueWindow;
    if (!isLiveBrowserWindow(queueWindow) || !geometry || !isUsableRect(bounds)) return false;
    try {
      applyZoomToWindow(queueWindow, geometry.scale);
    } catch {}
    try {
      queueWindow.setBounds(bounds);
    } catch {
      return false;
    }
    try {
      if (isWin) queueWindow.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
      if (isMac) queueWindow.setAlwaysOnTop(true, MAC_TOPMOST_LEVEL);
    } catch {}
    try {
      if (typeof queueWindow.isVisible !== "function" || !queueWindow.isVisible()) {
        queueWindow.showInactive();
      }
      if (typeof queueWindow.isVisible === "function" && !queueWindow.isVisible()) return false;
    } catch {
      return false;
    }
    if (options.focus === true) {
      try {
        queueWindow.focus();
      } catch {}
    }
    keepOutOfTaskbar(queueWindow);
    return true;
  }

  function hideQueueWindow() {
    const queueWindow = overflowPresentation.queueWindow;
    if (!isLiveBrowserWindow(queueWindow)) return;
    try {
      queueWindow.hide();
    } catch {}
  }

  function resetQueueStateAfterDestroy(options = {}) {
    clearQueueCommitTimer();
    overflowPresentation.queueWindow = null;
    overflowPresentation.queueReady = false;
    overflowPresentation.queueDrawerOpen = false;
    overflowPresentation.queueDrawerCommittedOpen = false;
    overflowPresentation.queueDrawerMeasuredHeight = 0;
    overflowPresentation.queuePresentedRevision = 0;
    overflowPresentation.queuePendingCommit = null;
    overflowPresentation.queueLastSignature = "";
    overflowPresentation.queueLastPayload = null;
    overflowPresentation.queueBounds = null;
    overflowPresentation.queueCommittedBounds = null;
    if (options.resetEpisode === true) {
      overflowPresentation.queueAttemptedInOverflowEpisode = false;
    }
  }

  function destroyQueueWindow(options = {}) {
    const queueWindow = overflowPresentation.queueWindow;
    overflowPresentation.queueExpectedDestroy = true;
    if (isLiveBrowserWindow(queueWindow)) {
      try {
        queueWindow.destroy();
      } catch {}
    }
    overflowPresentation.queueExpectedDestroy = false;
    resetQueueStateAfterDestroy(options);
  }

  function fallbackFromQueueFailure(reason) {
    permLog(`permission queue unavailable; falling back to request stack: ${reason}`);
    destroyQueueWindow({ resetEpisode: false });
    overflowPresentation.mode = "overflow";
    overflowPresentation.queueAttemptedInOverflowEpisode = true;
    state.presentation.reconcilePermissionPresentation("queue-fallback");
    repositionDependentBubbles();
  }

  function armQueueCommitDeadline() {
    const commit = overflowPresentation.queuePendingCommit;
    if (!commit || commit.sent !== true) return;
    clearQueueCommitTimer();
    const remaining = Math.max(0, Number(commit.deadlineAt) - Date.now());
    if (remaining <= 0) {
      fallbackFromQueueFailure("presentation ACK timeout");
      return;
    }
    overflowPresentation.queueCommitDeadlineTimer = setTimeout(() => {
      overflowPresentation.queueCommitDeadlineTimer = null;
      const current = overflowPresentation.queuePendingCommit;
      if (!current || current.revision !== commit.revision) return;
      fallbackFromQueueFailure("presentation ACK timeout");
    }, remaining);
  }

  function sendPendingQueueCommit() {
    const queueWindow = overflowPresentation.queueWindow;
    const commit = overflowPresentation.queuePendingCommit;
    if (!overflowPresentation.queueReady || !isLiveBrowserWindow(queueWindow) || !commit)
      return false;
    try {
      queueWindow.webContents.send("permission-queue-show", commit.payload);
      commit.sent = true;
      armQueueCommitDeadline();
      return true;
    } catch (err) {
      fallbackFromQueueFailure(
        `presentation send failed: ${err && err.message ? err.message : err}`
      );
      return false;
    }
  }

  function createQueueWindow(geometry) {
    if (isLiveBrowserWindow(overflowPresentation.queueWindow)) return true;
    if (overflowPresentation.queueAttemptedInOverflowEpisode) return false;
    overflowPresentation.queueAttemptedInOverflowEpisode = true;
    const initialSize = getQueueCompactSize(geometry);
    let queueWindow;
    try {
      queueWindow = new BrowserWindow({
        width: initialSize.width,
        height: initialSize.height,
        x: 0,
        y: 0,
        show: false,
        frame: false,
        transparent: true,
        alwaysOnTop: !isMac,
        resizable: false,
        skipTaskbar: true,
        hasShadow: false,
        focusable: true,
        ...(isLinux ? { type: LINUX_WINDOW_TYPE } : {}),
        ...(isMac ? { type: "panel", acceptFirstMouse: true } : {}),
        webPreferences: {
          preload: path.join(__dirname, "..", "preload-permission-queue.js"),
          nodeIntegration: false,
          contextIsolation: true,
        },
      });
      overflowPresentation.queueWindow = queueWindow;
      overflowPresentation.queueReady = false;
      if (isWin) queueWindow.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
      if (isMac) queueWindow.setAlwaysOnTop(true, MAC_TOPMOST_LEVEL);

      queueWindow.webContents.once("did-finish-load", () => {
        if (overflowPresentation.queueWindow !== queueWindow || !isLiveBrowserWindow(queueWindow))
          return;
        overflowPresentation.queueReady = true;
        const currentGeometry = createPresentationGeometry();
        if (currentGeometry) applyZoomToWindow(queueWindow, currentGeometry.scale);
        sendPendingQueueCommit();
      });
      const fail = (reason) => {
        if (overflowPresentation.queueWindow !== queueWindow) return;
        fallbackFromQueueFailure(reason);
      };
      queueWindow.webContents.once("did-fail-load", (_event, code, description) => {
        fail(`load failed (${code || "unknown"}: ${description || "unknown"})`);
      });
      queueWindow.webContents.on("render-process-gone", (_event, details) => {
        fail(`renderer exited (${details && details.reason ? details.reason : "unknown"})`);
      });
      queueWindow.on("closed", () => {
        if (overflowPresentation.queueWindow !== queueWindow) return;
        if (overflowPresentation.queueExpectedDestroy) return;
        fallbackFromQueueFailure("window closed");
      });
      const loadResult = queueWindow.loadFile(path.join(__dirname, "..", "permission-queue.html"));
      if (loadResult && typeof loadResult.catch === "function") {
        loadResult.catch((err) => fail(err && err.message ? err.message : String(err)));
      }
      ctx.guardAlwaysOnTop(queueWindow);
      return true;
    } catch (err) {
      if (isLiveBrowserWindow(queueWindow)) {
        overflowPresentation.queueExpectedDestroy = true;
        try {
          queueWindow.destroy();
        } catch {}
        overflowPresentation.queueExpectedDestroy = false;
      }
      resetQueueStateAfterDestroy({ resetEpisode: false });
      overflowPresentation.queueAttemptedInOverflowEpisode = true;
      permLog(`permission queue create failed: ${err && err.message ? err.message : err}`);
      return false;
    }
  }

  function prepareQueueCommit(entries, visibleEntries, hiddenEntries, queueBounds, geometry) {
    if (!createQueueWindow(geometry)) return false;
    const visibleIds = new Set(visibleEntries.map((entry) => entry.uiEntryId));
    const payloadBase = buildQueuePayload(entries, visibleIds);
    const signature = JSON.stringify(payloadBase);

    if (signature === overflowPresentation.queueLastSignature) {
      overflowPresentation.queueBounds = queueBounds;
      if (overflowPresentation.queuePendingCommit) {
        overflowPresentation.queuePendingCommit.queueBounds = queueBounds;
        sendPendingQueueCommit();
      } else if (overflowPresentation.queuePresentedRevision > 0) {
        overflowPresentation.queueCommittedBounds = queueBounds;
      }
      return true;
    }

    overflowPresentation.revision += 1;
    const existingDeadline = overflowPresentation.queuePendingCommit
      ? overflowPresentation.queuePendingCommit.deadlineAt
      : 0;
    const deadlineAt = computeQueueCommitDeadline(existingDeadline, Date.now());
    const payload = {
      ...payloadBase,
      revision: overflowPresentation.revision,
    };
    overflowPresentation.queueLastSignature = signature;
    overflowPresentation.queueLastPayload = payload;
    overflowPresentation.queueBounds = queueBounds;
    overflowPresentation.queuePendingCommit = {
      revision: payload.revision,
      visibleEntryIds: new Set(visibleIds),
      hiddenEntryIds: new Set(hiddenEntries.map((entry) => entry.uiEntryId)),
      deadlineAt,
      queueBounds,
      drawerOpen: payload.drawerOpen,
      payload,
      sent: false,
    };
    sendPendingQueueCommit();
    return true;
  }

  function getEntryLayoutForIds(entries, geometry, ids, includeQueue) {
    const selected = entries.filter((entry) => ids.has(entry.uiEntryId));
    ensureExpandedBudgets(selected, geometry);
    return computePresentationLayout(selected, geometry, { includeQueue });
  }

  function applyCommittedOverflowPresentation(entries, geometry) {
    const queueVisible =
      overflowPresentation.queuePresentedRevision > 0 &&
      isLiveBrowserWindow(overflowPresentation.queueWindow);
    if (!queueVisible) {
      ensureExpandedBudgets(entries, geometry);
      const fallbackLayout = computePresentationLayout(entries, geometry);
      const allIds = new Set(entries.map((entry) => entry.uiEntryId));
      applyRequestPresentation(entries, fallbackLayout, geometry, { visibleEntryIds: allIds });
      hideQueueWindow();
      return true;
    }

    const layout = getEntryLayoutForIds(
      entries,
      geometry,
      overflowPresentation.visibleEntryIds,
      true
    );
    const queueBounds = overflowPresentation.queueCommittedBounds || layout.queueBounds;
    if (!showQueueWindow(queueBounds, geometry)) {
      fallbackFromQueueFailure("window could not be shown");
      return false;
    }
    applyRequestPresentation(entries, layout, geometry, {
      visibleEntryIds: overflowPresentation.visibleEntryIds,
      hideAll: overflowPresentation.queueDrawerCommittedOpen,
    });
    return true;
  }

  function applyNormalPresentation(entries, layout, geometry) {
    const allIds = new Set(entries.map((entry) => entry.uiEntryId));
    const slackRemeasureCandidates = collectSlackRemeasureCandidates(entries);
    applyRequestPresentation(entries, layout, geometry, { visibleEntryIds: allIds });
    requestSlackRemeasureForNewlyVisible(slackRemeasureCandidates);
    overflowPresentation.visibleEntryIds = allIds;
    overflowPresentation.mode = "normal";
    destroyQueueWindow({ resetEpisode: true });
  }

  function cleanupOverflowSelections() {
    const liveIds = new Set();
    for (const entry of pendingPermissions) {
      if (!entry || entry.remoteOnly || !isLiveBrowserWindow(entry.bubble)) continue;
      ensurePermissionUiIdentity(entry);
      liveIds.add(entry.uiEntryId);
    }
    if (!liveIds.has(overflowPresentation.selectedGlobalEntryId)) {
      overflowPresentation.selectedGlobalEntryId = null;
    }
    for (const [sessionKey, uiEntryId] of overflowPresentation.selectedEntryBySession) {
      if (!liveIds.has(uiEntryId)) overflowPresentation.selectedEntryBySession.delete(sessionKey);
    }
  }

  function repositionBubbles() {
    state.presentation.reconcilePermissionPresentation("reposition");
  }

  function hidePermissionSurfacesForPet() {
    let cutoff = 0;
    for (const entry of pendingPermissions) {
      if (!entry || entry.remoteOnly) continue;
      ensurePermissionUiIdentity(entry);
      cutoff = Math.max(cutoff, entry.uiOrdinal);
    }
    overflowPresentation.petHidden = true;
    overflowPresentation.petHiddenCutoffOrdinal = cutoff || null;
    overflowPresentation.queueDrawerOpen = false;
    state.presentation.reconcilePermissionPresentation("pet-hidden");
  }

  function showPermissionSurfacesForPet() {
    overflowPresentation.petHidden = false;
    overflowPresentation.petHiddenCutoffOrdinal = null;
    state.presentation.reconcilePermissionPresentation("pet-shown");
  }

  function setPermissionSurfacesFullscreenSuppressed(suppressed) {
    const target = suppressed === true;
    if (overflowPresentation.fullscreenSuppressed === target) return false;
    overflowPresentation.fullscreenSuppressed = target;
    if (target) overflowPresentation.queueDrawerOpen = false;
    state.presentation.reconcilePermissionPresentation(
      target ? "fullscreen-suppressed" : "fullscreen-restored"
    );
    return true;
  }

  function handleCompositionActive(event, active) {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const perm = pendingPermissions.find((entry) => entry.bubble === senderWin);
    if (!perm) return;
    ensureBubblePresentationState(perm);
    perm.compositionActive = active === true;
    state.presentation.reconcilePermissionPresentation("composition-changed");
    repositionDependentBubbles();
  }

  function isQueueSender(event) {
    const senderWin = BrowserWindow.fromWebContents(event && event.sender);
    return !!(
      senderWin &&
      senderWin === overflowPresentation.queueWindow &&
      isLiveBrowserWindow(senderWin)
    );
  }

  function handleQueuePresentationAck(event, acknowledgement) {
    if (!isQueueSender(event)) return false;
    const commit = overflowPresentation.queuePendingCommit;
    const revision = Number(acknowledgement && acknowledgement.revision);
    if (!commit || !Number.isInteger(revision) || revision !== commit.revision) return false;

    const measuredHeight = Number(acknowledgement && acknowledgement.height);
    if (commit.drawerOpen && measuredHeight > 0) {
      overflowPresentation.queueDrawerMeasuredHeight = Math.ceil(measuredHeight);
      const geometry = createPresentationGeometry();
      if (geometry) {
        commit.queueBounds = computePresentationLayout([], geometry, {
          includeQueue: true,
          drawerOpen: true,
        }).queueBounds;
      }
    }

    clearQueueCommitTimer();
    overflowPresentation.queuePresentedRevision = revision;
    overflowPresentation.visibleEntryIds = new Set(commit.visibleEntryIds);
    overflowPresentation.queueDrawerCommittedOpen = commit.drawerOpen === true;
    overflowPresentation.queueCommittedBounds = commit.queueBounds;
    overflowPresentation.queuePendingCommit = null;

    const geometry = createPresentationGeometry();
    const entries = getLocalPresentationEntries();
    if (geometry) {
      if (!applyCommittedOverflowPresentation(entries, geometry)) return false;
    }
    for (const entry of entries) {
      if (commit.hiddenEntryIds.has(entry.uiEntryId)) {
        state.remote.announceSlackPermission(entry);
      } else if (
        commit.visibleEntryIds.has(entry.uiEntryId) &&
        entry._slackPermissionAnnounced !== true
      ) {
        state.sendPermissionPresentation(entry);
      }
    }
    state.hotkeys.syncPermissionShortcuts();
    repositionDependentBubbles();
    if (typeof ctx.reapplyMacVisibility === "function") {
      try {
        ctx.reapplyMacVisibility();
      } catch {}
    }
    return true;
  }

  function handleQueueDrawerOpen(event) {
    if (!isQueueSender(event) || overflowPresentation.mode !== "overflow") return false;
    if (isSwitchingLocked()) {
      state.presentation.reconcilePermissionPresentation("queue-open-locked");
      return false;
    }
    overflowPresentation.queueDrawerOpen = true;
    overflowPresentation.queueDrawerMeasuredHeight = 0;
    state.presentation.reconcilePermissionPresentation("queue-open");
    const geometry = createPresentationGeometry();
    if (geometry && overflowPresentation.queuePendingCommit) {
      if (
        !showQueueWindow(overflowPresentation.queuePendingCommit.queueBounds, geometry, {
          focus: true,
        })
      ) {
        fallbackFromQueueFailure("drawer could not be shown");
        return false;
      }
    }
    repositionDependentBubbles();
    return true;
  }

  function restoreCommittedRequestsBeforeQueueCollapse() {
    const geometry = createPresentationGeometry();
    if (!geometry) return null;
    const entries = getLocalPresentationEntries();
    const visibleEntries = entries.filter((entry) =>
      overflowPresentation.visibleEntryIds.has(entry.uiEntryId)
    );
    ensureExpandedBudgets(visibleEntries, geometry);
    const layout = computePresentationLayout(visibleEntries, geometry, { includeQueue: true });
    applyRequestPresentation(entries, layout, geometry, {
      visibleEntryIds: overflowPresentation.visibleEntryIds,
    });
    overflowPresentation.queueDrawerCommittedOpen = false;
    overflowPresentation.queueCommittedBounds = layout.queueBounds;
    if (!showQueueWindow(layout.queueBounds, geometry)) {
      fallbackFromQueueFailure("launcher could not be restored");
      return null;
    }
    return { geometry, entries, layout };
  }

  function handleQueueDrawerClose(event) {
    if (!isQueueSender(event)) return false;
    overflowPresentation.queueDrawerOpen = false;
    restoreCommittedRequestsBeforeQueueCollapse();
    state.presentation.reconcilePermissionPresentation("queue-close");
    repositionDependentBubbles();
    return true;
  }

  function setExpandedFromQueue(entry) {
    if (!entry) return false;
    const previous = state.expandedPermissionEntry;
    if (previous && previous !== entry) {
      ensureBubblePresentationState(previous);
      if (previous.compositionActive) return false;
      previous.expanded = false;
      previous.measurementEpoch += 1;
      state.sendPermissionPresentation(previous);
    }
    ensureBubblePresentationState(entry);
    if (!entry.expanded) {
      entry.expanded = true;
      entry.measurementEpoch += 1;
      entry.expandedHeightBudget = 0;
      entry.expandedBudgetKey = "";
      entry.expandedHeightBudgetMeasured = false;
    }
    state.expandedPermissionEntry = entry;
    state.sendPermissionPresentation(entry);
    return true;
  }

  function handleQueueSelect(event, selection) {
    if (!isQueueSender(event) || isSwitchingLocked()) return false;
    const uiEntryId =
      selection && typeof selection.uiEntryId === "string" ? selection.uiEntryId : "";
    const intent = selection && typeof selection.intent === "string" ? selection.intent : "";
    const entries = getLocalPresentationEntries();
    const target = entries.find((entry) => entry.uiEntryId === uiEntryId);
    if (!target) {
      state.presentation.reconcilePermissionPresentation("queue-select-stale");
      return false;
    }
    const kind = queueEntryKind(target);
    const expectedIntent = kind === "ask" ? "answer" : kind === "plan" ? "view-plan" : "view";
    if (intent !== expectedIntent) return false;

    overflowPresentation.selectedGlobalEntryId = target.uiEntryId;
    overflowPresentation.selectedEntryBySession.set(
      getPermissionSessionKey(target),
      target.uiEntryId
    );
    if ((kind === "ask" || kind === "plan") && !setExpandedFromQueue(target)) return false;

    overflowPresentation.queueDrawerOpen = false;
    state.presentation.reconcilePermissionPresentation("queue-select");
    const pendingCommit = overflowPresentation.queuePendingCommit;
    if (pendingCommit && pendingCommit.visibleEntryIds.has(target.uiEntryId)) {
      overflowPresentation.visibleEntryIds = new Set(pendingCommit.visibleEntryIds);
    }
    const restored = restoreCommittedRequestsBeforeQueueCollapse();
    if (restored && isLiveBrowserWindow(target.bubble)) {
      if (kind === "ask" || kind === "plan") {
        try {
          target.bubble.focus();
        } catch {}
        try {
          target.bubble.webContents.send("permission-restore-active-control");
        } catch {}
      }
    }
    state.hotkeys.syncPermissionShortcuts();
    repositionDependentBubbles();
    if (typeof ctx.reapplyMacVisibility === "function") {
      try {
        ctx.reapplyMacVisibility();
      } catch {}
    }
    return true;
  }

  return {
    isLiveBrowserWindow,
    areBubbleBoundsSafe,
    repositionDependentBubbles,
    getVisibleBubbleBounds,
    getPermissionPresentationWindows,
    hasVisiblePermissionBubbles,
    hidePermissionSurfacesForPet,
    showPermissionSurfacesForPet,
    setPermissionSurfacesFullscreenSuppressed,
    estimateBubbleHeight,
    getTextScale,
    getBubbleWidth,
    getExpandedBubbleWidth,
    ensureBubblePresentationState,
    getCompactBubbleHeight,
    computeExpandedHeightBudget,
    getExpandedBudgetKey,
    getAnchorWorkArea,
    getHudAvoidRects,
    ensurePermissionUiIdentity,
    isEntryCutOffByPet,
    getLocalPresentationEntries,
    createPresentationGeometry,
    ensureExpandedBudgets,
    getPresentationEntrySize,
    getQueueCompactSize,
    getQueueDrawerSize,
    computePresentationLayout,
    queueEntryKind,
    tryAutoExpandAskOnArrival,
    isSwitchingLocked,
    isProtectedOverflowEntry,
    buildQueuePayload,
    applyRequestPresentation,
    collectSlackRemeasureCandidates,
    requestSlackRemeasureForNewlyVisible,
    showQueueWindow,
    hideQueueWindow,
    destroyQueueWindow,
    fallbackFromQueueFailure,
    createQueueWindow,
    prepareQueueCommit,
    applyCommittedOverflowPresentation,
    applyNormalPresentation,
    cleanupOverflowSelections,
    repositionBubbles,
    handleCompositionActive,
    handleQueuePresentationAck,
    handleQueueDrawerOpen,
    handleQueueDrawerClose,
    handleQueueSelect,
  };
}

module.exports = {
  collectVisibleWindowBounds,
  isLiveBrowserWindow,
  areBubbleBoundsSafe,
  stackHeightForSizes,
  computeQueueCommitDeadline,
  queueAgentLabel,
  createOverflowQueue,
};
