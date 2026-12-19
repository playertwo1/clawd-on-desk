"use strict";

// Shared tool-matching and tool-input fingerprinting helpers for hook adapters.
// Zero third-party dependencies — Node built-in `crypto` only.

const crypto = require("crypto");

const TOOL_MATCH_STRING_MAX = 240;
const TOOL_MATCH_ARRAY_MAX = 16;
const TOOL_MATCH_OBJECT_KEYS_MAX = 32;
const TOOL_MATCH_DEPTH_MAX = 6;
const DEFAULT_TRUNCATION_SUFFIX = "\u2026";

function normalizeToolUseId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function resolveTruncationSuffix(options) {
  if (options && typeof options.truncationSuffix === "string") {
    return options.truncationSuffix;
  }
  return DEFAULT_TRUNCATION_SUFFIX;
}

function normalizeToolMatchValue(value, depth = 0, options = {}) {
  let currentDepth = depth;
  let opts = options;
  if (typeof depth === "object" && depth !== null) {
    opts = depth;
    currentDepth = 0;
  }
  if (currentDepth > TOOL_MATCH_DEPTH_MAX) return null;
  if (Array.isArray(value)) {
    return value
      .slice(0, TOOL_MATCH_ARRAY_MAX)
      .map((entry) => normalizeToolMatchValue(entry, currentDepth + 1, opts));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort().slice(0, TOOL_MATCH_OBJECT_KEYS_MAX)) {
      out[key] = normalizeToolMatchValue(value[key], currentDepth + 1, opts);
    }
    return out;
  }
  if (typeof value === "string") {
    if (value.length > TOOL_MATCH_STRING_MAX) {
      const suffix = resolveTruncationSuffix(opts);
      return `${value.slice(0, Math.max(0, TOOL_MATCH_STRING_MAX - suffix.length))}${suffix}`;
    }
    return value;
  }
  return value;
}

function buildToolInputFingerprint(toolInput, options = {}) {
  if (!toolInput || typeof toolInput !== "object") return null;
  const normalized = normalizeToolMatchValue(toolInput, 0, options);
  return crypto
    .createHash("sha1")
    .update(JSON.stringify(normalized))
    .digest("hex");
}

function createToolMatchHelpers(options = {}) {
  const boundOptions = { truncationSuffix: resolveTruncationSuffix(options) };
  return {
    normalizeToolUseId,
    normalizeToolMatchValue: (value, depth = 0) => normalizeToolMatchValue(value, depth, boundOptions),
    buildToolInputFingerprint: (toolInput) => buildToolInputFingerprint(toolInput, boundOptions),
  };
}

module.exports = {
  TOOL_MATCH_STRING_MAX,
  TOOL_MATCH_ARRAY_MAX,
  TOOL_MATCH_OBJECT_KEYS_MAX,
  TOOL_MATCH_DEPTH_MAX,
  DEFAULT_TRUNCATION_SUFFIX,
  normalizeToolUseId,
  normalizeToolMatchValue,
  buildToolInputFingerprint,
  createToolMatchHelpers,
};
