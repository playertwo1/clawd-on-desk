"use strict";

const DONE_BADGES = new Set(["done", "interrupted"]);
const COMPLETION_EVENTS = new Set(["Stop", "StopFailure", "ApiError", "event_msg:task_complete"]);

function isCompletion(entry) {
  if (!entry || entry.headless === true || !DONE_BADGES.has(entry.badge)) return false;
  const le = entry.lastEvent;
  return !!(le && COMPLETION_EVENTS.has(le.rawEvent));
}

function classifyHttpStatus(status) {
  if (status === 429) return "rate-limited";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "not-found";
  return `http-${status}`;
}

function classifyTransportError(err) {
  return err && (err.name === "AbortError" || err.code === "ABORT_ERR") ? "timeout" : "network";
}

function retryAfterMsFrom(headers, maxDelayMs = 60000) {
  if (!headers || typeof headers.get !== "function") return 0;
  let raw = null;
  try {
    raw = headers.get("retry-after");
  } catch {
    return 0;
  }
  const seconds = Number(String(raw || "").trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(seconds * 1000, maxDelayMs);
}

module.exports = {
  DONE_BADGES,
  COMPLETION_EVENTS,
  isCompletion,
  classifyHttpStatus,
  classifyTransportError,
  retryAfterMsFrom,
};
