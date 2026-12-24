"use strict";

const { canOfferLocalFolder, focusUnavailableReasonKey } = globalThis.ClawdSessionFocusUnavailable;
const { taggedFallbackTag } = globalThis.ClawdSessionHudTaggedFallback;

const HUD_MAX_EXPANDED_ROWS = 3;
const HUD_MAX_EXPANDED_ROWS_LABELS = 5;
const HUD_TITLE_MAX_UNITS = 15;
const RECENT_DONE_UNREAD_MS = 60 * 1000;
const SESSION_ACTION_FEEDBACK_MS = 4000;

let snapshot = {
  sessions: [],
  orderedIds: [],
  hudTotalNonIdle: 0,
  hudLastTitle: null,
  hudShowStateLabels: true,
  hudShowElapsed: true,
  hudShowStateElapsed: false,
  hudShowContextUsage: true,
  hudShowQuota: true,
  hudPinned: false,
  accountQuota: [],
};
let i18nPayload = { lang: "en", translations: {} };

const unreadSessions = new Set();
const prevBadges = new Map();
const pendingFolderSessions = new Set();
const pendingFocusSessions = new Set();
let sessionActionFeedback = null;
let sessionActionFeedbackTimer = null;
let i18nRevision = 0;

// Keyed DOM caches so unchanged rows, folded row, and pin button retain node
// identity, hover state, and focus across snapshots.
const renderedRows = new Map();
let foldedRowEntry = null;
let pinButtonEntry = null;

function resetRenderedHudCache() {
  renderedRows.clear();
  foldedRowEntry = null;
  pinButtonEntry = null;
}

function rowRenderSignature(session, now) {
  const feedbackText = sessionFeedbackText(session.id, now);
  return JSON.stringify([
    i18nRevision,
    i18nPayload && i18nPayload.lang ? i18nPayload.lang : "en",
    snapshot.hudShowStateLabels !== false,
    snapshot.hudShowElapsed !== false,
    snapshot.hudShowStateElapsed === true,
    snapshot.hudShowContextUsage !== false,
    unreadSessions.has(session.id),
    pendingFolderSessions.has(session.id),
    pendingFocusSessions.has(session.id),
    feedbackText,
    session.id,
    session.state || "",
    session.effectiveState || "",
    session.badge || "",
    session.activeSubagentCount || 0,
    !!session.pendingAttention,
    !!session.startupRecovered,
    session.lastEvent && session.lastEvent.rawEvent ? session.lastEvent.rawEvent : "",
    session.displayTitle || "",
    session.sessionTitle || "",
    session.codexProfileLabel || "",
    session.displaySessionTag || "",
    session.agentId || "",
    session.sourceType || "",
    session.sourceDisplayLabel || "",
    session.sourceLabel || "",
    session.iconUrl || "",
    session.canFocus === true,
    session.focusUnavailableReason || "",
    session.cwd || "",
    session.editor || "",
    session.pid || 0,
    !!session.isRemote,
    session.claudeProfileLabel || "",
    session.claudeConfigDir || "",
    session.contextUsage
      ? [
          session.contextUsage.used ?? null,
          session.contextUsage.limit ?? null,
          session.contextUsage.percent ?? null,
        ]
      : null,
    session.planProgress
      ? [
          session.planProgress.completed ?? null,
          session.planProgress.total ?? null,
          session.planProgress.percent ?? null,
        ]
      : null,
    session.updatedAt ?? null,
    session.stateEnteredAt ?? null,
  ]);
}

const hudEl = document.getElementById("hud");

function isHudSession(session) {
  return (
    !!session &&
    !session.headless &&
    session.state !== "sleeping" &&
    !session.hiddenFromHud &&
    !session.hudHiddenByPreference
  );
}

function t(key) {
  const dict = i18nPayload && i18nPayload.translations ? i18nPayload.translations : {};
  return dict[key] || key;
}

function formatStateDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) {
    const rem = sec % 60;
    return rem > 0 ? `${min}m${rem}s` : `${min}m`;
  }
  const hr = Math.floor(min / 60);
  const minRem = min % 60;
  return minRem > 0 ? `${hr}h${minRem}m` : `${hr}h`;
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 5) return t("sessionJustNow");
  if (sec < 60) return t("sessionHudElapsedSec").replace("{n}", sec);
  const min = Math.floor(sec / 60);
  if (min < 5) {
    const secRem = sec % 60;
    return t("sessionHudElapsedMinSec").replace("{m}", min).replace("{s}", secRem);
  }
  if (min < 60) return t("sessionMinAgo").replace("{n}", min);
  const hr = Math.floor(min / 60);
  return t("sessionHrAgo").replace("{n}", hr);
}

function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1000000) {
    const formatted = (n / 1000000).toFixed(n >= 10000000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}m`;
  }
  if (n >= 1000) {
    const formatted = (n / 1000).toFixed(n >= 10000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

function titleFor(session) {
  return session.displayTitle || session.sessionTitle || session.id || "";
}

function titleUnits(value) {
  let units = 0;
  for (const ch of String(value || "")) {
    if (/\s/.test(ch)) units += 0.5;
    else units += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return units;
}

function shortenHudTitle(value) {
  const full = String(value || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!full || titleUnits(full) <= HUD_TITLE_MAX_UNITS) return full;

  let units = 0;
  let out = "";
  for (const ch of full) {
    const nextUnits = /\s/.test(ch) ? 0.5 : ch.charCodeAt(0) > 0x7f ? 2 : 1;
    if (units + nextUnits > HUD_TITLE_MAX_UNITS) break;
    out += ch;
    units += nextUnits;
  }

  let trimmed = out.trimEnd();
  const next = full[trimmed.length] || "";
  if (/[A-Za-z0-9]/.test(trimmed.slice(-1)) && /[A-Za-z0-9]/.test(next)) {
    const wordTrimmed = trimmed.replace(/\s+\S*$/, "").trimEnd();
    if (wordTrimmed && titleUnits(wordTrimmed) >= HUD_TITLE_MAX_UNITS * 0.55) {
      trimmed = wordTrimmed;
    }
  }
  return `${trimmed}\u2026`;
}

function orderedHudSessions(currentSnapshot) {
  const sessions = Array.isArray(currentSnapshot.sessions) ? currentSnapshot.sessions : [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const ids = Array.isArray(currentSnapshot.orderedIds)
    ? currentSnapshot.orderedIds
    : sessions.map((session) => session.id);
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  const orderedIds = new Set(ordered.map((session) => session.id));
  const missing = sessions.filter((session) => !orderedIds.has(session.id));
  return ordered.concat(missing).filter(isHudSession);
}

const STATE_CHIP_MAP = {
  thinking: { key: "sessionThinking", cls: "chip-thinking" },
  working: { key: "sessionWorking", cls: "chip-working" },
  executing: { key: "sessionExecuting", cls: "chip-working" },
  juggling: { key: "sessionJuggling", cls: "chip-juggling" },
};

const EVENT_CHIP_MAP = {
  PreCompact: { key: "sessionSweeping", cls: "chip-sweeping" },
  PreCompress: { key: "sessionSweeping", cls: "chip-sweeping" },
  PermissionRequest: { key: "sessionNotification", cls: "chip-notification" },
  Elicitation: { key: "sessionNotification", cls: "chip-notification" },
  Notification: { key: "sessionNotification", cls: "chip-notification" },
  WorktreeCreate: { key: "sessionWorktree", cls: "chip-worktree" },
};

function makeChipInfo(entry) {
  return entry ? { label: t(entry.key), cls: entry.cls } : null;
}

function hasActiveSubagents(session) {
  return (
    Number.isSafeInteger(session && session.activeSubagentCount) && session.activeSubagentCount > 0
  );
}

// biome-ignore format: keep single-line regex match in session-hud-style.test.js
function showUnreadCompletion(session) {
  return !hasActiveSubagents(session) && !session.pendingAttention && session.badge === "done" && unreadSessions.has(session.id);
}

function stateChipInfo(session) {
  if (snapshot.hudShowStateLabels === false) {
    return session && session.startupRecovered
      ? { label: t("sessionRecovered"), cls: "chip-recovered" }
      : null;
  }
  if (session.badge === "interrupted")
    return { label: t("sessionBadgeInterrupted"), cls: "chip-interrupted" };
  if (session.pendingAttention) return makeChipInfo(EVENT_CHIP_MAP.PermissionRequest);
  const rawEvent = session && session.lastEvent && session.lastEvent.rawEvent;
  const eventChip = makeChipInfo(EVENT_CHIP_MAP[rawEvent]);
  if (
    eventChip &&
    (hasActiveSubagents(session) || (session.badge !== "done" && session.badge !== "interrupted"))
  )
    return eventChip;
  if (hasActiveSubagents(session))
    return makeChipInfo(STATE_CHIP_MAP[session.effectiveState] || STATE_CHIP_MAP.juggling);

  if (session.badge === "running") {
    const stateChip = makeChipInfo(STATE_CHIP_MAP[session.state]);
    if (stateChip) {
      return session.startupRecovered
        ? {
            label: `${t("sessionRecovered")} · ${stateChip.label}`,
            cls: `${stateChip.cls} chip-recovered`,
          }
        : stateChip;
    }
    if (session.startupRecovered) return { label: t("sessionRecovered"), cls: "chip-recovered" };
    return { label: t("sessionBadgeRunning"), cls: "chip-working" };
  }
  if (session.badge === "interrupted") {
    return { label: t("sessionBadgeInterrupted"), cls: "chip-interrupted" };
  }
  return null;
}

function usageChipInfo(session) {
  if (snapshot.hudShowContextUsage === false) return null;
  const usage = session && session.contextUsage;
  if (!usage) return null;
  const usedKnown = Number.isFinite(Number(usage.used));
  const percentKnown = Number.isFinite(Number(usage.percent));
  if (!usedKnown && !percentKnown) return null;
  if (percentKnown) {
    const percent = Math.max(0, Math.min(100, Math.round(Number(usage.percent))));
    const hasLimit = Number.isFinite(Number(usage.limit));
    let title;
    if (usedKnown && hasLimit) {
      title = t("sessionHudContextUsageTooltip")
        .replace("{used}", formatTokenCount(usage.used))
        .replace("{limit}", formatTokenCount(usage.limit))
        .replace("{percent}", percent);
    } else if (usedKnown) {
      title = t("sessionHudContextUsageTooltipUnknownLimit").replace(
        "{used}",
        formatTokenCount(usage.used)
      );
    } else {
      // Token counts unavailable (e.g. Qoder tokenCountsAvailable:false):
      // show only the percentage, never a misleading "0 tokens" tooltip.
      title = `${percent}%`;
    }
    return {
      label: `${percent}%`,
      cls: percent >= 90 ? "usage-hot" : percent >= 75 ? "usage-warm" : "usage-neutral",
      title,
    };
  }
  const usedLabel = formatTokenCount(usage.used);
  return {
    label: usedLabel,
    cls: "usage-neutral",
    title: t("sessionHudContextUsageTooltipUnknownLimit").replace("{used}", usedLabel),
  };
}

const BELL_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg>`;
const FOCUS_UNAVAILABLE_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l16 16"/><path d="M9.5 5h5"/><path d="M7 9h10"/><path d="M5 14h9"/><path d="M12 19h5"/></svg>`;
const FOLDER_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h6l2 2h10v9H3z"/><path d="M3 7V5h6l2 2"/></svg>`;
const PIN_SVG_FILLED = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;
const PIN_SVG_OUTLINE = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;

function updateUnread(sessions) {
  const now = Date.now();
  const currentIds = new Set(sessions.map((s) => s.id));
  for (const id of unreadSessions) {
    if (!currentIds.has(id)) unreadSessions.delete(id);
  }
  for (const session of sessions) {
    const prev = prevBadges.get(session.id);
    const curr = session.badge;
    if (curr !== "done") {
      unreadSessions.delete(session.id);
    } else if (prev !== undefined && prev !== "done") {
      unreadSessions.add(session.id);
    } else if (prev === undefined) {
      const updatedAt = Number(session.updatedAt);
      if (Number.isFinite(updatedAt) && now - updatedAt <= RECENT_DONE_UNREAD_MS) {
        unreadSessions.add(session.id);
      }
    }
    prevBadges.set(session.id, curr);
  }
  for (const id of prevBadges.keys()) {
    if (!currentIds.has(id)) prevBadges.delete(id);
  }
}

function splitHudLayout(sessions) {
  const maxRows =
    snapshot.hudShowStateLabels === false ? HUD_MAX_EXPANDED_ROWS : HUD_MAX_EXPANDED_ROWS_LABELS;
  const expanded = sessions.slice(0, maxRows);
  const folded = sessions.slice(maxRows);
  return { expanded, folded };
}

function focusUnavailableTooltip(session) {
  return t(focusUnavailableReasonKey(session));
}

function announceHud(message, priority) {
  if (!message) return;
  const announcer = globalThis.ClawdLiveAnnouncer;
  if (!announcer) return;
  if (priority === "assertive" && typeof announcer.announceAssertive === "function") {
    announcer.announceAssertive(message);
  } else if (typeof announcer.announcePolite === "function" && priority !== "assertive") {
    announcer.announcePolite(message);
  } else if (typeof announcer.announce === "function") {
    announcer.announce(message, { priority: priority === "assertive" ? "assertive" : "polite" });
  }
}

function showSessionFeedback(sessionId, message, priority = "polite") {
  if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
  sessionActionFeedback = {
    sessionId,
    message,
    expiresAt: Date.now() + SESSION_ACTION_FEEDBACK_MS,
  };
  announceHud(message, priority);
  render();
  sessionActionFeedbackTimer = setTimeout(() => {
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
    render();
  }, SESSION_ACTION_FEEDBACK_MS);
}

function sessionFeedbackText(sessionId, now) {
  if (!sessionActionFeedback || sessionActionFeedback.sessionId !== sessionId) return "";
  return sessionActionFeedback.expiresAt > now ? sessionActionFeedback.message : "";
}

function focusFailureText(result) {
  const reason = result && typeof result.reason === "string" ? result.reason : "";
  if (reason === "session-not-found" || reason === "invalid-session-id") {
    return t("sessionFocusSessionNotFoundShort");
  }
  if (
    reason === "window-not-found" ||
    reason === "no-window" ||
    reason === "no-source-pid" ||
    reason === "no-process-window" ||
    reason === "no-gui-process" ||
    reason === "process-changed" ||
    reason === "unverified-codex-process" ||
    reason === "codex-thread-fallback-no-source-pid" ||
    reason === "codebuddy-terminal-fallback-no-source-pid"
  ) {
    return t("sessionFocusWindowNotFoundShort");
  }
  if (
    reason === "open-failed" ||
    reason === "external-open-unavailable" ||
    reason === "desktop-not-found" ||
    reason === "desktop-ambiguous" ||
    reason === "desktop-unconfirmed" ||
    reason === "launch-failed" ||
    reason === "launch-unconfirmed" ||
    reason === "process-focus-failed" ||
    reason === "process-focus-unconfirmed" ||
    reason === "process-query-failed" ||
    reason === "unsupported-platform" ||
    reason === "codex-thread-fallback-failed" ||
    reason === "codebuddy-terminal-fallback-failed" ||
    reason === "codebuddy-app-not-found" ||
    reason === "codebuddy-app-activation-failed" ||
    reason === "codebuddy-app-activation-unavailable"
  ) {
    return t("sessionFocusExternalAppFailedShort");
  }
  return t("sessionFocusFailedShort");
}

function openFolderFailureText(result) {
  if (result && result.status === "error" && result.message) {
    return t("sessionOpenFolderFailed").replace("{reason}", result.message);
  }
  return t("sessionOpenFolderUnavailable");
}

function createRowForSession(session, now) {
  const row = document.createElement("div");
  row.className = "row";
  const canFocus = session.canFocus === true;
  const feedbackText = sessionFeedbackText(session.id, now);
  if (!canFocus) {
    row.classList.add("row-unfocusable");
    row.title = focusUnavailableTooltip(session);
  }

  const rowMain = document.createElement("button");
  rowMain.type = "button";
  rowMain.className = "row-main";
  rowMain.setAttribute("data-focus-key", `session:${session.id}`);
  rowMain.disabled =
    typeof pendingFocusSessions !== "undefined" && pendingFocusSessions.has(session.id);

  const left = document.createElement("div");
  left.className = "left";

  const statusState =
    hasActiveSubagents(session) && session.badge !== "interrupted"
      ? "running"
      : session.badge || "idle";
  const statusApi = globalThis.ClawdStatusIndicator;
  const indicator =
    statusApi && typeof statusApi.sessionStatusIndicator === "function"
      ? statusApi.sessionStatusIndicator(statusState)
      : { className: `dot-${statusState}`, labelKey: "sessionBadgeIdle", svg: "" };
  const statusLabel = t(indicator.labelKey);
  const dot = document.createElement("span");
  dot.className = `dot ${indicator.className}`;
  dot.title = statusLabel;
  if (indicator.svg) dot.innerHTML = indicator.svg;
  const statusSr = document.createElement("span");
  statusSr.className = "sr-only";
  statusSr.textContent = statusLabel;
  dot.appendChild(statusSr);
  left.appendChild(dot);

  if (session.iconUrl) {
    const img = document.createElement("img");
    img.className = "agent-icon";
    img.alt = "";
    img.src = session.iconUrl;
    left.appendChild(img);
  }

  // Source marker for non-local sessions (compact emoji indicator)
  if (session.sourceType && session.sourceType !== "local") {
    const sourceMarker = document.createElement("span");
    sourceMarker.className = `hud-source hud-source-${session.sourceType}`;
    sourceMarker.title = session.sourceDisplayLabel || session.sourceLabel || "";
    sourceMarker.textContent = session.sourceType === "wsl" ? "🐧" : "🔗";
    left.appendChild(sourceMarker);
  }

  const title = document.createElement("span");
  const sessionTitle = titleFor(session);
  const fullTitle = session.codexProfileLabel
    ? `${session.codexProfileLabel} · ${sessionTitle}`
    : sessionTitle;
  const shortTitle = shortenHudTitle(fullTitle);
  title.className = feedbackText ? "title session-inline-feedback" : "title";
  const fallbackTag = !feedbackText && taggedFallbackTag(session);
  if (fallbackTag) {
    // Reserve the entire separator/tag, yielding project text and elapsed time
    // first when the compact HUD cannot fit every secondary field.
    title.classList.add("title-tagged-fallback");
    left.classList.add("left-tagged-fallback");
    row.classList.add("row-tagged-fallback");
    const suffix = ` · ${fallbackTag}`;
    const label = document.createElement("span");
    label.className = "title-fallback-label";
    label.textContent = fullTitle.slice(0, -suffix.length);
    const tag = document.createElement("span");
    tag.className = "title-fallback-tag";
    tag.textContent = suffix;
    title.appendChild(label);
    title.appendChild(tag);
    title.title = fullTitle;
  } else {
    title.textContent = feedbackText || shortTitle;
  }
  if (feedbackText) {
    title.title = feedbackText;
    title.setAttribute("aria-live", "polite");
  } else if (shortTitle && shortTitle !== fullTitle) {
    title.title = fullTitle;
  }
  left.appendChild(title);

  const showElapsed = snapshot.hudShowElapsed !== false;
  const right = document.createElement("span");
  right.className = "right";
  let hasRightContent = false;

  if (showUnreadCompletion(session)) {
    const bell = document.createElement("span");
    bell.className = "completion-bell unread-bell";
    bell.innerHTML = BELL_SVG;
    right.appendChild(bell);
    hasRightContent = true;
  }

  let openFolderBtn = null;
  if (!canFocus) {
    if (!feedbackText) {
      const marker = document.createElement("span");
      marker.className = "focus-unavailable";
      marker.innerHTML = FOCUS_UNAVAILABLE_SVG;
      marker.title = focusUnavailableTooltip(session);
      marker.setAttribute("aria-label", focusUnavailableTooltip(session));
      right.appendChild(marker);
      hasRightContent = true;
    }

    if (canOfferLocalFolder(session)) {
      const openFolder = document.createElement("button");
      openFolder.type = "button";
      openFolder.className = "open-folder-button";
      openFolder.setAttribute("data-focus-key", `folder:${session.id}`);
      openFolder.innerHTML = FOLDER_SVG;
      openFolder.title = t("dashboardOpenFolder");
      openFolder.setAttribute("aria-label", t("dashboardOpenFolder"));
      openFolder.disabled = pendingFolderSessions.has(session.id);
      openFolder.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (pendingFolderSessions.has(session.id)) return;
        pendingFolderSessions.add(session.id);
        openFolder.disabled = true;
        render();
        let feedbackMessage = "";
        try {
          const result = await window.sessionHudAPI.openSessionFolder(session.id);
          if (!result || result.status !== "ok") {
            feedbackMessage = openFolderFailureText(result);
          }
        } catch (err) {
          feedbackMessage = t("sessionOpenFolderFailed").replace(
            "{reason}",
            err && err.message ? err.message : String(err)
          );
          console.warn("open session folder threw:", err);
        }
        pendingFolderSessions.delete(session.id);
        if (feedbackMessage) showSessionFeedback(session.id, feedbackMessage);
        else render();
      });
      openFolderBtn = openFolder;
    }
  }

  if (!feedbackText && session.claudeProfileLabel) {
    const profileChip = document.createElement("span");
    profileChip.className = "profile-chip";
    profileChip.textContent = session.claudeProfileLabel;
    profileChip.title = session.claudeConfigDir
      ? `${t("sessionClaudeProfile")}: ${session.claudeConfigDir}`
      : t("sessionClaudeProfile");
    right.appendChild(profileChip);
    hasRightContent = true;
  }

  const chipInfo = feedbackText ? null : stateChipInfo(session);
  if (chipInfo) {
    const chip = document.createElement("span");
    chip.className = `state-chip ${chipInfo.cls}`;
    if (
      snapshot.hudShowStateElapsed === true &&
      Number.isFinite(session.stateEnteredAt) &&
      (session.badge === "running" || session.pendingAttention)
    ) {
      chip.dataset.stateLabel = chipInfo.label;
      chip.dataset.stateEnteredAt = String(session.stateEnteredAt);
      chip.textContent = `${chipInfo.label} ${formatStateDuration(now - session.stateEnteredAt)}`;
    } else {
      chip.textContent = chipInfo.label;
    }
    right.appendChild(chip);
    hasRightContent = true;
  }

  const usageInfo = feedbackText ? null : usageChipInfo(session);
  if (usageInfo && usageInfo.label) {
    const chip = document.createElement("span");
    chip.className = `usage-chip ${usageInfo.cls}`;
    chip.textContent = usageInfo.label;
    chip.title = usageInfo.title;
    right.appendChild(chip);
    hasRightContent = true;
  }

  if (showElapsed && !feedbackText) {
    const updatedAt = Number(session.updatedAt) || now;
    const elapsed = document.createElement("span");
    elapsed.className = "elapsed";
    elapsed.dataset.updatedAt = String(updatedAt);
    elapsed.textContent = formatElapsed(now - updatedAt);
    right.appendChild(elapsed);
    hasRightContent = true;
  }

  rowMain.appendChild(left);
  if (hasRightContent) {
    if (fallbackTag) {
      // The elapsed column contributes zero to the grid's intrinsic floor;
      // mandatory chips retain their complete width while time can ellipsize.
      right.classList.add("right-tagged-fallback");
      right.style.gridTemplateColumns = Array.from(right.children, (child) =>
        child.className === "elapsed" ? "minmax(0, 1fr)" : "max-content"
      ).join(" ");
    }
    rowMain.appendChild(right);
  }
  row.appendChild(rowMain);
  if (openFolderBtn) {
    row.appendChild(openFolderBtn);
  }

  if (!feedbackText && session.planProgress) {
    const plan = session.planProgress;
    const progressText = t("codexPlanProgress")
      .replace("{completed}", plan.completed)
      .replace("{total}", plan.total)
      .replace("{percent}", plan.percent);
    // An absolute 2px overlay uses no horizontal flex space, including at
    // 160% HUD scale. The full steps/percentage stay available on hover.
    const track = document.createElement("div");
    track.className = "plan-progress-track";
    track.setAttribute("aria-label", progressText);
    const fill = document.createElement("div");
    fill.className = "plan-progress-fill";
    fill.style.width = String(Math.max(0, Math.min(100, plan.percent))) + "%";
    track.appendChild(fill);
    row.appendChild(track);
    row.title = row.title ? row.title + " · " + progressText : progressText;
  }

  rowMain.addEventListener("click", async () => {
    if (!canFocus) {
      unreadSessions.delete(session.id);
      showSessionFeedback(session.id, focusUnavailableTooltip(session));
      if (window.sessionHudAPI && typeof window.sessionHudAPI.ackCompletion === "function") {
        Promise.resolve(window.sessionHudAPI.ackCompletion(session.id)).catch((err) => {
          console.warn("ack completion threw:", err);
        });
      }
      return;
    }

    if (pendingFocusSessions.has(session.id)) return;
    pendingFocusSessions.add(session.id);
    rowMain.disabled = true;
    render();
    let succeeded = false;
    let feedbackMessage = "";
    try {
      const result = await window.sessionHudAPI.focusSession(session.id);
      if (result && result.status === "ok") {
        succeeded = true;
      } else {
        feedbackMessage = focusFailureText(result);
      }
    } catch (err) {
      feedbackMessage = focusFailureText(null);
      console.warn("focus session threw:", err);
    }
    pendingFocusSessions.delete(session.id);
    if (succeeded) {
      unreadSessions.delete(session.id);
      render();
      if (window.sessionHudAPI && typeof window.sessionHudAPI.ackCompletion === "function") {
        Promise.resolve(window.sessionHudAPI.ackCompletion(session.id)).catch((err) => {
          console.warn("ack completion threw:", err);
        });
      }
    } else {
      showSessionFeedback(session.id, feedbackMessage, "assertive");
    }
  });

  return row;
}

function createFoldedRow(count) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "row row-folded";
  row.setAttribute("data-focus-key", "folded");

  const left = document.createElement("div");
  left.className = "left";

  const statusApi = globalThis.ClawdStatusIndicator;
  const indicator =
    statusApi && typeof statusApi.sessionStatusIndicator === "function"
      ? statusApi.sessionStatusIndicator("idle")
      : { className: "dot-idle", labelKey: "sessionBadgeIdle", svg: "" };
  const statusLabel = t(indicator.labelKey);
  const dot = document.createElement("span");
  dot.className = `dot ${indicator.className}`;
  dot.title = statusLabel;
  if (indicator.svg) dot.innerHTML = indicator.svg;
  const statusSr = document.createElement("span");
  statusSr.className = "sr-only";
  statusSr.textContent = statusLabel;
  dot.appendChild(statusSr);
  left.appendChild(dot);

  const title = document.createElement("span");
  title.className = "title";
  title.textContent = t("sessionHudOtherActive").replace("{n}", count);
  left.appendChild(title);

  row.appendChild(left);

  row.addEventListener("click", () => {
    window.sessionHudAPI.openDashboard();
  });

  return row;
}

function applyPinButtonState(btn, pinned) {
  btn.className = pinned ? "pin-btn pinned" : "pin-btn";
  btn.innerHTML = pinned ? PIN_SVG_FILLED : PIN_SVG_OUTLINE;
  const tipKey = pinned ? "sessionHudUnpinTooltip" : "sessionHudPinTooltip";
  btn.title = t(tipKey);
  btn.setAttribute("aria-label", t(tipKey));
}

function createPinButton(pinned) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.setAttribute("data-focus-key", "pin");
  applyPinButtonState(btn, pinned);
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    window.sessionHudAPI.setPinned(!(snapshot.hudPinned === true));
  });
  return btn;
}

function captureHudFocus() {
  const active = document.activeElement;
  if (!active || !hudEl || typeof hudEl.contains !== "function" || !hudEl.contains(active)) {
    return null;
  }
  const key =
    typeof active.getAttribute === "function" ? active.getAttribute("data-focus-key") : null;
  if (!key) return null;
  const focusables =
    typeof hudEl.querySelectorAll === "function"
      ? Array.from(hudEl.querySelectorAll("[data-focus-key]"))
      : [];
  const index = focusables.indexOf(active);
  return { key, index };
}

function restoreHudFocus(saved) {
  if (!saved || !hudEl || typeof hudEl.querySelectorAll !== "function") return;
  const focusables = Array.from(hudEl.querySelectorAll("[data-focus-key]"));
  if (!focusables.length) return;
  let target = focusables.find(
    (node) =>
      typeof node.getAttribute === "function" && node.getAttribute("data-focus-key") === saved.key
  );
  if (!target) {
    const fallbackIndex = Math.max(0, Math.min(saved.index, focusables.length - 1));
    target = focusables[fallbackIndex] || focusables[0];
  }
  if (target && typeof target.focus === "function") {
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  }
}

function render() {
  const savedFocus = captureHudFocus();
  const sessions = orderedHudSessions(snapshot);
  const currentIds = new Set(sessions.map((session) => session.id));
  for (const sessionId of pendingFolderSessions) {
    if (!currentIds.has(sessionId)) pendingFolderSessions.delete(sessionId);
  }
  for (const sessionId of pendingFocusSessions) {
    if (!currentIds.has(sessionId)) pendingFocusSessions.delete(sessionId);
  }
  if (sessionActionFeedback && !currentIds.has(sessionActionFeedback.sessionId)) {
    if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
  }
  updateUnread(sessions);
  hudEl.classList.add("has-pin");
  // The HUD shows sessions only; account quota now lives in the pet-attached
  // quota ring window (quota-ring.html).
  if (!sessions.length) {
    resetRenderedHudCache();
    hudEl.replaceChildren();
    return;
  }

  const now = Date.now();
  const { expanded, folded } = splitHudLayout(sessions);
  const langKey = i18nPayload && i18nPayload.lang ? i18nPayload.lang : "en";
  const desiredNodes = [];
  const expandedIds = new Set();
  const canReconcileInPlace =
    typeof hudEl.insertBefore === "function" && typeof hudEl.removeChild === "function";

  for (const session of expanded) {
    expandedIds.add(session.id);
    const sig = rowRenderSignature(session, now);
    const existing = renderedRows.get(session.id);
    if (existing && existing.sig === sig) {
      desiredNodes.push(existing.node);
    } else {
      const nextNode = createRowForSession(session, now);
      if (
        canReconcileInPlace &&
        typeof hudEl.replaceChild === "function" &&
        existing &&
        existing.node.parentNode === hudEl
      ) {
        hudEl.replaceChild(nextNode, existing.node);
      }
      renderedRows.set(session.id, { node: nextNode, sig });
      desiredNodes.push(nextNode);
    }
  }

  for (const [sessionId, entry] of renderedRows.entries()) {
    if (!expandedIds.has(sessionId)) {
      if (canReconcileInPlace && entry.node.parentNode === hudEl) hudEl.removeChild(entry.node);
      renderedRows.delete(sessionId);
    }
  }

  if (folded.length > 0) {
    const foldedSig = `${i18nRevision}|${langKey}|${folded.length}`;
    if (foldedRowEntry && foldedRowEntry.sig === foldedSig) {
      desiredNodes.push(foldedRowEntry.node);
    } else {
      const nextFolded = createFoldedRow(folded.length);
      if (
        canReconcileInPlace &&
        typeof hudEl.replaceChild === "function" &&
        foldedRowEntry &&
        foldedRowEntry.node.parentNode === hudEl
      ) {
        hudEl.replaceChild(nextFolded, foldedRowEntry.node);
      }
      foldedRowEntry = { node: nextFolded, sig: foldedSig };
      desiredNodes.push(nextFolded);
    }
  } else if (foldedRowEntry) {
    if (canReconcileInPlace && foldedRowEntry.node.parentNode === hudEl) {
      hudEl.removeChild(foldedRowEntry.node);
    }
    foldedRowEntry = null;
  }

  const pinned = snapshot.hudPinned === true;
  const pinSig = `${i18nRevision}|${langKey}|${pinned}`;
  if (pinButtonEntry && pinButtonEntry.sig === pinSig) {
    desiredNodes.push(pinButtonEntry.node);
  } else if (pinButtonEntry) {
    applyPinButtonState(pinButtonEntry.node, pinned);
    pinButtonEntry.sig = pinSig;
    desiredNodes.push(pinButtonEntry.node);
  } else {
    const pinBtn = createPinButton(pinned);
    pinButtonEntry = { node: pinBtn, sig: pinSig };
    desiredNodes.push(pinBtn);
  }

  // Reconcile child order in place without tearing down unchanged nodes.
  if (canReconcileInPlace) {
    let cursor = hudEl.firstChild;
    for (const node of desiredNodes) {
      if (node === cursor) {
        cursor = cursor.nextSibling;
      } else {
        hudEl.insertBefore(node, cursor);
      }
    }
    while (cursor) {
      const next = cursor.nextSibling;
      hudEl.removeChild(cursor);
      cursor = next;
    }
  } else if (typeof hudEl.replaceChildren === "function") {
    hudEl.replaceChildren(...desiredNodes);
  } else {
    hudEl.innerHTML = "";
    for (const node of desiredNodes) {
      hudEl.appendChild(node);
    }
  }

  const focusStillInside =
    document.activeElement &&
    typeof hudEl.contains === "function" &&
    hudEl.contains(document.activeElement);
  if (savedFocus && !focusStillInside) {
    restoreHudFocus(savedFocus);
  }
}

function updateElapsedLabels() {
  const now = Date.now();
  for (const elapsed of document.querySelectorAll(".elapsed[data-updated-at]")) {
    const updatedAt = Number(elapsed.dataset.updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    elapsed.textContent = formatElapsed(now - updatedAt);
  }
  for (const chip of document.querySelectorAll(".state-chip[data-state-entered-at]")) {
    const enteredAt = Number(chip.dataset.stateEnteredAt);
    const label = chip.dataset.stateLabel || "";
    if (!Number.isFinite(enteredAt) || !label) continue;
    chip.textContent = `${label} ${formatStateDuration(now - enteredAt)}`;
  }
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

let hudListenersBound = false;
let hudElapsedTimer = null;

function renderInitError(err) {
  console.error("session-hud init failed:", err);
  const errorMessage =
    t("bootstrapErrorDashboardTitle") !== "bootstrapErrorDashboardTitle"
      ? t("bootstrapErrorDashboardTitle")
      : "Couldn't load sessions";
  const retryLabel = t("bootstrapRetry") !== "bootstrapRetry" ? t("bootstrapRetry") : "Try again";

  const panel = document.createElement("div");
  panel.className = "hud-error";
  panel.setAttribute("role", "alert");

  const msg = document.createElement("span");
  msg.className = "hud-error-message";
  msg.textContent = errorMessage;

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "hud-retry-btn a11y-target";
  retryBtn.textContent = retryLabel;
  retryBtn.addEventListener("click", () => {
    init().catch(renderInitError);
  });

  panel.appendChild(msg);
  panel.appendChild(retryBtn);
  resetRenderedHudCache();
  hudEl.replaceChildren(panel);
  announceHud(errorMessage, "assertive");
}

async function init() {
  if (!hudListenersBound) {
    hudListenersBound = true;
    window.sessionHudAPI.onLangChange((payload) => {
      i18nPayload = payload || i18nPayload;
      i18nRevision += 1;
      syncDocumentLang(i18nPayload && i18nPayload.lang);
      render();
    });
    window.sessionHudAPI.onSessionSnapshot((nextSnapshot) => {
      snapshot = nextSnapshot || snapshot;
      render();
    });
  }

  i18nPayload = (await window.sessionHudAPI.getI18n()) || i18nPayload;
  i18nRevision += 1;
  syncDocumentLang(i18nPayload && i18nPayload.lang);
  render();
  if (!hudElapsedTimer) {
    hudElapsedTimer = setInterval(updateElapsedLabels, 1000);
  }
}

init().catch(renderInitError);
