"use strict";

// Shared prompt-title extraction and secret-redaction helpers for hook adapters.
// Zero third-party dependencies — pure JavaScript only.

const SESSION_TITLE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]+/g;
const SESSION_TITLE_MAX = 80;
const PROMPT_TITLE_MAX = 40;
const PROMPT_TITLE_SECRET_RE =
  /\b(api[_-]?key|authorization|bearer|password|passwd|private[_-]?key|secret|token)\b|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|[A-Za-z0-9+/=_-]{32,}/i;

// Truncate by Unicode code points so surrogate pairs are never split.
function truncateTitle(text, maxLength) {
  const points = Array.from(text);
  return points.length > maxLength
    ? `${points.slice(0, maxLength - 1).join("")}\u2026`
    : text;
}

function normalizeTitle(value, maxLength = SESSION_TITLE_MAX) {
  if (typeof value !== "string") return null;
  const collapsed = value
    .replace(SESSION_TITLE_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;
  return truncateTitle(collapsed, maxLength);
}

function looksSecretishPromptTitle(value) {
  return typeof value === "string" && PROMPT_TITLE_SECRET_RE.test(value);
}

function extractPromptTitle(prompt, maxLength = PROMPT_TITLE_MAX) {
  if (typeof prompt !== "string") return null;
  for (const line of prompt.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate) continue;
    // Judge the complete first non-blank line before truncation, and never
    // fall through to subsequent lines once it looks like a secret.
    if (looksSecretishPromptTitle(candidate)) return null;
    return normalizeTitle(candidate, maxLength);
  }
  return null;
}

module.exports = {
  SESSION_TITLE_CONTROL_RE,
  SESSION_TITLE_MAX,
  PROMPT_TITLE_MAX,
  PROMPT_TITLE_SECRET_RE,
  truncateTitle,
  normalizeTitle,
  looksSecretishPromptTitle,
  extractPromptTitle,
};
