// src/permission/mobile-observation.js — Frozen scalar-only projection for mobile permission observation

const crypto = require("crypto");
const { getAgent } = require("../../agents/registry");

function createMobileObservation(state) {
  const {
    ctx,
    t,
    pendingPermissions,
    presentationByEntry,
    mobilePermissionProjection,
    mobilePermissionSubscribers,
    permLog,
  } = state;

  function frozenMobilePermissionFeature() {
    return Object.freeze({
      supported: true,
      enabled: state.mobilePermissionObservationEnabled,
    });
  }

  function frozenProjectionRecords() {
    const records = [...mobilePermissionProjection.values()];
    records.sort(
      (left, right) =>
        left.presentedAt - right.presentedAt || left.requestId.localeCompare(right.requestId)
    );
    return Object.freeze(records);
  }

  function mobilePermissionLog(message) {
    try {
      permLog(message);
    } catch {
      // Observation diagnostics must not affect permission decision/fallback
      // semantics, even if the optional rotating debug log is unavailable.
    }
  }

  function emitMobilePermissionObservation(event) {
    const frozenEvent = Object.freeze(event);
    for (const listener of [...mobilePermissionSubscribers]) {
      try {
        listener(frozenEvent);
      } catch {
        mobilePermissionLog(`mobile permission observer callback failed type=${event.type}`);
      }
    }
  }

  function isCurrentMobilePresentation(entry, marker = presentationByEntry.get(entry)) {
    if (!entry || !marker || !pendingPermissions.includes(entry)) return false;
    if (!state.hotkeys.isActionablePermissionEntry(entry)) return false;
    if (entry.remoteOnly === true || entry._delayedResolve === true) return false;
    if (state.automation.isPermissionEntryHeadless(entry)) return false;
    const agent = getAgent(typeof entry.agentId === "string" ? entry.agentId : "");
    if (!agent || agent.capabilities.mobilePermissionObservation !== true) return false;
    if (!entry.bubble || marker.bubble !== entry.bubble) return false;
    try {
      if (typeof marker.bubble.isDestroyed === "function" && marker.bubble.isDestroyed())
        return false;
    } catch {
      return false;
    }
    return true;
  }

  function buildMobilePermissionRecord(entry, marker) {
    const session =
      ctx.sessions && typeof ctx.sessions.get === "function"
        ? ctx.sessions.get(entry.sessionId)
        : null;
    return Object.freeze({
      requestId: marker.requestId,
      agentId: state.remote.compactRemoteApprovalText(entry.agentId || "", 80),
      toolName: state.remote.compactRemoteApprovalText(
        entry.toolName || t("approvalUnknownTool"),
        80
      ),
      summary: state.remote.buildRemoteApprovalSummary(entry),
      folder: state.remote.compactRemoteApprovalText(
        state.remote.basenameForDisplay((session && session.cwd) || entry.cwd || ""),
        80
      ),
      presentedAt: marker.presentedAt,
    });
  }

  function publishMobilePermissionEntry(entry, { emit = true } = {}) {
    if (!state.mobilePermissionObservationEnabled) return null;
    const marker = presentationByEntry.get(entry);
    if (!isCurrentMobilePresentation(entry, marker)) return null;
    if (mobilePermissionProjection.has(marker.requestId)) {
      return mobilePermissionProjection.get(marker.requestId);
    }
    let record;
    try {
      record = buildMobilePermissionRecord(entry, marker);
    } catch {
      mobilePermissionLog(`mobile permission publish failed requestId=${marker.requestId}`);
      return null;
    }
    mobilePermissionProjection.set(marker.requestId, record);
    mobilePermissionLog(
      `mobile permission publish requestId=${record.requestId} agent=${record.agentId} tool=${record.toolName}`
    );
    if (emit) emitMobilePermissionObservation({ type: "upsert", record });
    return record;
  }

  function markMobilePermissionPresented(entry, bubble) {
    try {
      let marker = presentationByEntry.get(entry);
      if (!marker) {
        marker = Object.freeze({
          bubble,
          requestId: crypto.randomBytes(16).toString("hex"),
          presentedAt: Date.now(),
        });
        presentationByEntry.set(entry, marker);
      }
      publishMobilePermissionEntry(entry);
      return marker;
    } catch {
      // Observation is strictly advisory. Marker generation/projection failures
      // must never affect the blocking permission request or its fallback path.
      mobilePermissionLog("mobile permission presentation marker failed");
      return null;
    }
  }

  function replaceMobilePermissionProjection(enabled) {
    mobilePermissionProjection.clear();
    if (enabled) {
      for (const entry of pendingPermissions) publishMobilePermissionEntry(entry, { emit: false });
    }
    const feature = frozenMobilePermissionFeature();
    const records = frozenProjectionRecords();
    mobilePermissionLog(
      `mobile permission replace enabled=${feature.enabled} count=${records.length}`
    );
    emitMobilePermissionObservation({ type: "replace", feature, records });
  }

  function retractMobilePermissionEntry(entry, disposition) {
    const marker = presentationByEntry.get(entry);
    if (!marker || !mobilePermissionProjection.delete(marker.requestId)) return;
    const reason = disposition && disposition.reason ? disposition.reason : "cancelled";
    const decided = !!(disposition && disposition.decided === true);
    mobilePermissionLog(
      `mobile permission retract requestId=${marker.requestId} reason=${reason} decided=${decided}`
    );
    emitMobilePermissionObservation({
      type: "retract",
      requestId: marker.requestId,
      reason,
      decided,
    });
  }

  const permissionObservation = Object.freeze({
    setEnabled(enabled) {
      const next = enabled === true;
      if (next === state.mobilePermissionObservationEnabled) return;
      state.mobilePermissionObservationEnabled = next;
      replaceMobilePermissionProjection(next);
    },
    snapshot() {
      return Object.freeze({
        feature: frozenMobilePermissionFeature(),
        records: frozenProjectionRecords(),
      });
    },
    subscribe(listener) {
      if (typeof listener !== "function")
        throw new TypeError("permissionObservation.subscribe requires a listener");
      mobilePermissionSubscribers.add(listener);
      return () => mobilePermissionSubscribers.delete(listener);
    },
  });

  return {
    mobilePermissionLog,
    publishMobilePermissionEntry,
    markMobilePermissionPresented,
    replaceMobilePermissionProjection,
    retractMobilePermissionEntry,
    permissionObservation,
  };
}

module.exports = {
  createMobileObservation,
};
