"use strict";

// Shared, zero-dependency session title sanitization and prompt title
// extraction for CommonJS hooks and core modules.
//
// Leaf module by contract: must have zero CommonJS dependencies so AppImage
// materialization, hook dependency preflight, and low-risk hooks (such as
// copilot-hook.js) can load it with no cycles or transitive load-time failures.

// C0/C1 control characters plus Unicode bidirectional formatting marks that can
// visually reorder and disguise filenames or commands even when rendered via
// textContent.
const SESSION_TITLE_CONTROL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional C0/C1 control-character stripping
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E-\u200F\u202A-\u202E\u2066-\u2069]+/g;
const SESSION_TITLE_MAX = 80;
const PROMPT_TITLE_MAX = 40;
const PROMPT_TITLE_SECRET_RE =
  /\b(api[_-]?key|authorization|bearer|password|passwd|private[_-]?key|secret|token)\b|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|[A-Za-z0-9+/=_-]{32,}/i;

function replaceUnpairedSurrogates(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] + value[index + 1];
        index += 1;
      } else {
        result += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += "\uFFFD";
    } else {
      result += value[index];
    }
  }
  return result;
}

function resolveMaxLength(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeTitle(value, optionsOrMaxLength) {
  if (typeof value !== "string") return null;

  let maxLength = SESSION_TITLE_MAX;
  let ellipsis = true;
  if (typeof optionsOrMaxLength === "number") {
    maxLength = resolveMaxLength(optionsOrMaxLength, SESSION_TITLE_MAX);
  } else if (optionsOrMaxLength && typeof optionsOrMaxLength === "object") {
    if (optionsOrMaxLength.maxLength !== undefined) {
      maxLength = resolveMaxLength(optionsOrMaxLength.maxLength, SESSION_TITLE_MAX);
    }
    if (typeof optionsOrMaxLength.ellipsis === "boolean") {
      ellipsis = optionsOrMaxLength.ellipsis;
    }
  }

  const collapsed = replaceUnpairedSurrogates(value)
    .replace(SESSION_TITLE_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;

  const characters = Array.from(collapsed);
  if (characters.length <= maxLength) return collapsed;
  if (!ellipsis) return characters.slice(0, maxLength).join("");
  return `${characters.slice(0, maxLength - 1).join("")}\u2026`;
}

function looksSecretishPromptTitle(value) {
  return typeof value === "string" && PROMPT_TITLE_SECRET_RE.test(value);
}

function extractPromptTitle(prompt, options) {
  if (typeof prompt !== "string") return null;

  const maxLength =
    typeof options === "number"
      ? resolveMaxLength(options, PROMPT_TITLE_MAX)
      : options && typeof options === "object"
        ? resolveMaxLength(options.maxLength, PROMPT_TITLE_MAX)
        : PROMPT_TITLE_MAX;
  const ellipsis =
    options && typeof options === "object" && typeof options.ellipsis === "boolean"
      ? options.ellipsis
      : true;

  for (const line of prompt.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate) continue;
    // Judge the complete first non-blank line before truncation so a secret
    // past the truncation boundary is never leaked, and never fall through to
    // subsequent lines.
    if (looksSecretishPromptTitle(candidate)) return null;
    return normalizeTitle(candidate, { maxLength, ellipsis });
  }
  return null;
}

function resolveSessionTitle(payload, event, options = {}) {
  if (!payload || typeof payload !== "object") return { title: null, fromPrompt: false };
  const opts = options && typeof options === "object" ? options : {};
  const titleMaxLength = resolveMaxLength(opts.titleMaxLength, SESSION_TITLE_MAX);
  const promptMaxLength = resolveMaxLength(opts.promptMaxLength, PROMPT_TITLE_MAX);
  const promptEvent = typeof opts.promptEvent === "string" ? opts.promptEvent : "UserPromptSubmit";

  const sessionTitle = normalizeTitle(payload.session_title, titleMaxLength);
  if (sessionTitle) return { title: sessionTitle, fromPrompt: false };
  if (event === promptEvent) {
    const title = extractPromptTitle(payload.prompt, { maxLength: promptMaxLength });
    return { title, fromPrompt: !!title };
  }
  return { title: null, fromPrompt: false };
}

module.exports = {
  SESSION_TITLE_CONTROL_RE,
  SESSION_TITLE_MAX,
  PROMPT_TITLE_MAX,
  PROMPT_TITLE_SECRET_RE,
  replaceUnpairedSurrogates,
  normalizeTitle,
  looksSecretishPromptTitle,
  extractPromptTitle,
  resolveSessionTitle,
};
