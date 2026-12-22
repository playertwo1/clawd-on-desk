"use strict";

const path = require("node:path");
const { createQuotaCredentialStore } = require("./quota-credential-store");

const DEFAULT_NTFY_NOTIFY = Object.freeze({
  enabled: false,
  serverUrl: "https://ntfy.sh",
  topic: "",
  notifyOnDone: true,
  notifyOnError: true,
  outputMode: "off",
});

const OUTPUT_MODES = new Set(["off", "full"]);
const ALLOWED_KEYS = new Set([
  "enabled",
  "serverUrl",
  "topic",
  "notifyOnDone",
  "notifyOnError",
  "outputMode",
]);
const TOPIC_RE = /^[A-Za-z0-9_-]{1,128}$/;
const INVALID_SERVER_URL_MARKER = "invalid-server-url";

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasControlChars(value) {
  if (typeof value !== "string") return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function trimString(value, maxLen = 512) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function normalizeServerUrl(value, fallback = DEFAULT_NTFY_NOTIFY.serverUrl) {
  if (value === undefined) return fallback;
  if (typeof value !== "string") return INVALID_SERVER_URL_MARKER;
  if (hasControlChars(value)) {
    const bounded = value.slice(0, 2048);
    return hasControlChars(bounded) || !isValidServerUrl(bounded)
      ? bounded
      : INVALID_SERVER_URL_MARKER;
  }
  const trimmed = trimString(value, 2048);
  if (!trimmed) return fallback;
  const stripped = trimmed.replace(/\/+$/, "");
  if (isValidServerUrl(stripped)) return stripped;
  return trimmed;
}

function isValidServerUrl(value) {
  if (typeof value !== "string" || hasControlChars(value)) return false;
  const raw = trimString(value, 2048);
  if (!raw) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.hostname) return false;
  if (parsed.username || parsed.password) return false;
  return true;
}

function isInsecureHttpUrl(value) {
  if (!isValidServerUrl(value)) return false;
  const parsed = new URL(trimString(value, 2048));
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]";
}

function isValidTopic(value) {
  if (typeof value !== "string" || hasControlChars(value)) return false;
  const trimmed = value.trim();
  return TOPIC_RE.test(trimmed);
}

function normalizeOutputMode(value, fallback = DEFAULT_NTFY_NOTIFY.outputMode) {
  return typeof value === "string" && OUTPUT_MODES.has(value) ? value : fallback;
}

function cloneDefaultNtfyNotify() {
  return { ...DEFAULT_NTFY_NOTIFY };
}

function normalizeNtfyNotify(value, defaultsValue = DEFAULT_NTFY_NOTIFY) {
  const defaults = isPlainObject(defaultsValue) ? defaultsValue : DEFAULT_NTFY_NOTIFY;
  const out = {
    enabled: defaults.enabled === true,
    serverUrl: normalizeServerUrl(defaults.serverUrl, DEFAULT_NTFY_NOTIFY.serverUrl),
    topic: isValidTopic(defaults.topic) ? trimString(defaults.topic, 128) : "",
    notifyOnDone: defaults.notifyOnDone !== false,
    notifyOnError: defaults.notifyOnError !== false,
    outputMode: normalizeOutputMode(defaults.outputMode, DEFAULT_NTFY_NOTIFY.outputMode),
  };
  if (!isPlainObject(value)) return out;
  if (typeof value.enabled === "boolean") out.enabled = value.enabled;
  if (value.serverUrl !== undefined) {
    out.serverUrl = normalizeServerUrl(value.serverUrl, out.serverUrl);
  }
  if (typeof value.topic === "string") {
    const trimmed = trimString(value.topic, 128);
    if (!trimmed) out.topic = "";
    else if (isValidTopic(trimmed)) out.topic = trimmed;
  }
  if (typeof value.notifyOnDone === "boolean") out.notifyOnDone = value.notifyOnDone;
  if (typeof value.notifyOnError === "boolean") out.notifyOnError = value.notifyOnError;
  if (value.outputMode !== undefined)
    out.outputMode = normalizeOutputMode(value.outputMode, out.outputMode);
  return out;
}

function validateNtfyNotify(value) {
  if (!isPlainObject(value))
    return { status: "error", message: "ntfyNotify must be a plain object" };
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key))
      return { status: "error", message: `ntfyNotify.${key} is not supported` };
  }
  if (typeof value.enabled !== "boolean") {
    return { status: "error", message: "ntfyNotify.enabled must be a boolean" };
  }
  if (value.serverUrl !== undefined) {
    if (
      typeof value.serverUrl !== "string" ||
      hasControlChars(value.serverUrl) ||
      !isValidServerUrl(value.serverUrl)
    ) {
      return { status: "error", message: "ntfyNotify.serverUrl must be a valid http or https URL" };
    }
  }
  if (value.topic !== undefined) {
    if (typeof value.topic !== "string" || hasControlChars(value.topic)) {
      return {
        status: "error",
        message: "ntfyNotify.topic must be a string without control characters",
      };
    }
    const trimmed = value.topic.trim();
    if (trimmed && !isValidTopic(trimmed)) {
      return {
        status: "error",
        message: "ntfyNotify.topic may only contain letters, numbers, underscores, and hyphens",
      };
    }
    if (value.enabled === true && !trimmed) {
      return {
        status: "error",
        message: "ntfyNotify.topic is required when ntfy notifications are enabled",
      };
    }
  } else if (value.enabled === true) {
    return {
      status: "error",
      message: "ntfyNotify.topic is required when ntfy notifications are enabled",
    };
  }
  for (const key of ["notifyOnDone", "notifyOnError"]) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      return { status: "error", message: `ntfyNotify.${key} must be a boolean` };
    }
  }
  if (value.outputMode !== undefined && !OUTPUT_MODES.has(value.outputMode)) {
    return { status: "error", message: "ntfyNotify.outputMode must be off or full" };
  }
  return { status: "ok" };
}

function readiness(config) {
  const normalized = normalizeNtfyNotify(config);
  if (!isValidServerUrl(normalized.serverUrl)) {
    return {
      ready: false,
      reason: "invalid-server-url",
      message: "Server URL must be a valid http or https URL",
      config: normalized,
    };
  }
  if (isPlainObject(config)) {
    if (typeof config.topic === "string" && hasControlChars(config.topic)) {
      return {
        ready: false,
        reason: "invalid-topic",
        message: "Topic must not contain control characters",
        config: normalized,
      };
    }
    if (typeof config.topic === "string" && config.topic.trim() && !isValidTopic(config.topic)) {
      return {
        ready: false,
        reason: "invalid-topic",
        message: "Topic may only contain letters, numbers, underscores, and hyphens",
        config: normalized,
      };
    }
  }
  if (!normalized.enabled) {
    return { ready: false, reason: "disabled", config: normalized };
  }
  if (!isValidTopic(normalized.topic)) {
    return {
      ready: false,
      reason: "missing-topic",
      message: "Topic is required",
      config: normalized,
    };
  }
  return {
    ready: true,
    config: normalized,
    endpointUrl: `${normalized.serverUrl}/${encodeURIComponent(normalized.topic)}`,
  };
}

function maskSecret(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  if (text.length < 10) return "****";
  return `${text.slice(0, 4)}......${text.slice(-4)}`;
}

function defaultTokenRecordPath(userDataDir) {
  return userDataDir ? path.join(userDataDir, "ntfy-notify-token.json") : "";
}

function createNtfyTokenStore(options = {}) {
  const fsImpl = options.fs || require("node:fs");
  const recordPath = options.recordPath || defaultTokenRecordPath(options.userDataDir);
  const STORAGE_UNAVAILABLE = "secure-storage-unavailable";
  const store = createQuotaCredentialStore(
    {
      CREDENTIAL_VERSION: 1,
      CREDENTIAL_KIND: "ntfy-bearer-token",
      DEFAULT_CREDENTIAL_PATH: recordPath,
      MAX_API_KEY_LENGTH: 1024,
      STORAGE_UNAVAILABLE,
      CREDENTIAL_INVALID: "invalid-token",
      keyName: "ntfy token",
      recordName: "ntfy token record",
      secretName: "ntfy bearer token",
    },
    {
      safeStorage: options.safeStorage,
      fs: fsImpl,
      recordPath,
      now: options.now,
      randomUUID: options.randomUUID,
      randomBytes: options.randomBytes,
    }
  );

  // Lazy in-memory cache: null when uncached, { token: string } once loaded/written.
  // Transient load/decryption failures are intentionally not cached so reads recover
  // automatically once the OS keychain is unlocked.
  let cache = null;

  function loadIntoCache() {
    if (cache !== null) {
      return { ok: true, token: cache.token };
    }
    try {
      const result = store.load();
      const token = result && typeof result.apiKey === "string" ? result.apiKey : "";
      cache = { token };
      return { ok: true, token };
    } catch (err) {
      return {
        ok: false,
        reason:
          err && err.code === STORAGE_UNAVAILABLE ? STORAGE_UNAVAILABLE : "credential-unreadable",
      };
    }
  }

  function readToken() {
    if (!recordPath) return "";
    const loaded = loadIntoCache();
    return loaded.ok ? loaded.token : "";
  }

  function writeToken(rawToken) {
    if (!recordPath) {
      return { status: "error", code: "write-failed", message: "Token path is required" };
    }
    if (typeof rawToken !== "string") {
      return { status: "error", code: "invalid-token", message: "Token must be a string" };
    }
    const trimmed = rawToken.trim();
    if (!trimmed) {
      try {
        if (typeof fsImpl.unlinkSync === "function") {
          fsImpl.unlinkSync(recordPath);
        }
      } catch (err) {
        if (!err || err.code !== "ENOENT") {
          cache = null;
          return {
            status: "error",
            code: "write-failed",
            message: err && err.message ? err.message : "Failed to clear token",
          };
        }
      }
      cache = { token: "" };
      return { status: "ok", configured: false, masked: "" };
    }
    if (hasControlChars(rawToken)) {
      return {
        status: "error",
        code: "invalid-token",
        message: "Token must not contain control characters",
      };
    }
    try {
      store.save(trimmed);
      cache = { token: trimmed };
      return { status: "ok", configured: true, masked: maskSecret(trimmed) };
    } catch (err) {
      cache = null;
      return {
        status: "error",
        code: (err && err.code) || "write-failed",
        message: (err && err.message) || "Failed to store token",
      };
    }
  }

  function readMaskedToken() {
    if (!recordPath) return { configured: false, masked: "", decryptable: false };
    const loaded = loadIntoCache();
    if (!loaded.ok) {
      return {
        configured: true,
        masked: "****",
        decryptable: false,
        reason: loaded.reason,
      };
    }
    if (!loaded.token) {
      return { configured: false, masked: "", decryptable: false };
    }
    return { configured: true, masked: maskSecret(loaded.token), decryptable: true };
  }

  return {
    readToken,
    writeToken,
    readMaskedToken,
    inspect: () => store.inspect(),
    inspectMetadata: () => store.inspectMetadata(),
  };
}

function redactionSecretsForNtfy(token) {
  return typeof token === "string" && token.trim() ? [token.trim()] : [];
}

module.exports = {
  DEFAULT_NTFY_NOTIFY,
  OUTPUT_MODES,
  cloneDefaultNtfyNotify,
  normalizeNtfyNotify,
  validateNtfyNotify,
  isValidServerUrl,
  normalizeServerUrl,
  isInsecureHttpUrl,
  isValidTopic,
  readiness,
  maskSecret,
  defaultTokenRecordPath,
  createNtfyTokenStore,
  redactionSecretsForNtfy,
};
