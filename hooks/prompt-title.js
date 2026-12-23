"use strict";

// hooks/prompt-title.js — Shared prompt-derived session title extraction and
// secret redaction across hook adapters.
// Zero third-party dependencies.

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitizer
const SESSION_TITLE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]+/g;
const SESSION_TITLE_MAX = 80;
const PROMPT_TITLE_MAX = 40;
const PROMPT_TITLE_SECRET_RE =
  /\b(api[_-]?key|authorization|bearer|password|passwd|private[_-]?key|secret|token)\b|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|[A-Za-z0-9+/=_-]{32,}/i;

function normalizePromptTitle(value, maxLength = PROMPT_TITLE_MAX) {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(SESSION_TITLE_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 1)}\u2026` : collapsed;
}

function looksSecretishPromptTitle(value) {
  return typeof value === "string" && PROMPT_TITLE_SECRET_RE.test(value);
}

function extractPromptTitle(prompt, options = {}) {
  if (typeof prompt !== "string") return null;
  const normalize =
    typeof options.normalize === "function"
      ? options.normalize
      : (candidate) =>
          normalizePromptTitle(
            candidate,
            typeof options.maxLength === "number" ? options.maxLength : PROMPT_TITLE_MAX
          );
  for (const line of prompt.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate) continue;
    // Judge the complete first non-blank prompt line before truncation, and
    // never fall through to later lines once it looks like a secret.
    if (looksSecretishPromptTitle(candidate)) return null;
    return normalize(candidate);
  }
  return null;
}

module.exports = {
  SESSION_TITLE_CONTROL_RE,
  SESSION_TITLE_MAX,
  PROMPT_TITLE_MAX,
  PROMPT_TITLE_SECRET_RE,
  normalizePromptTitle,
  looksSecretishPromptTitle,
  extractPromptTitle,
};
