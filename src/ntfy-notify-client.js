"use strict";

const crypto = require("node:crypto");
const settings = require("./ntfy-notify-settings");
const {
  buildCompletionMessage,
  buildTestMessage,
  encodeHeaderTitle,
} = require("./ntfy-message-format");

const DONE_BADGES = new Set(["done", "interrupted"]);
const COMPLETION_EVENTS = new Set(["Stop", "StopFailure", "ApiError", "event_msg:task_complete"]);

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_QUEUE = 50;
const DEFAULT_MAX_PER_MINUTE = 10;
const DEFAULT_RATE_WINDOW_MS = 60000;

function isCompletion(entry) {
  if (!entry || entry.headless === true || !DONE_BADGES.has(entry.badge)) return false;
  const le = entry.lastEvent;
  return !!(le && COMPLETION_EVENTS.has(le.rawEvent));
}

function dedupeKey(entry) {
  if (!entry || !entry.id) return "";
  if (entry.turnId !== undefined && entry.turnId !== null && String(entry.turnId).trim() !== "") {
    return `${entry.id}:turn:${String(entry.turnId).trim()}`;
  }
  const le = entry.lastEvent;
  return `${entry.id}:${le ? le.rawEvent : ""}:${le ? le.at : ""}`;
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

function scrubCredentials(text, token) {
  let out = String(text == null ? "" : text);
  if (typeof token === "string" && token.trim().length >= 4) {
    out = out.split(token.trim()).join("<redacted:ntfy-token>");
  }
  return out;
}

function createNtfyNotifyClient({
  getConfig = () => settings.cloneDefaultNtfyNotify(),
  getToken = () => "",
  getLang = () => "en",
  log = () => {},
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxQueue = DEFAULT_MAX_QUEUE,
  maxPerMinute = DEFAULT_MAX_PER_MINUTE,
  rateWindowMs = DEFAULT_RATE_WINDOW_MS,
  onStatusChange = () => {},
} = {}) {
  const lastNotified = new Map();
  const sentTurnKeys = new Set();
  const inFlightKeys = new Set();
  const queue = [];
  const sendTimestamps = [];
  let primed = false;
  let draining = null;
  let activeItem = null;
  let rateLimitedUntil = 0;
  let lastError = null; // { code, message, at }

  function recordSentTurnKey(key) {
    if (!key) return;
    if (sentTurnKeys.has(key)) sentTurnKeys.delete(key);
    sentTurnKeys.add(key);
    while (sentTurnKeys.size > 500) {
      const oldest = sentTurnKeys.values().next().value;
      if (oldest === undefined) break;
      sentTurnKeys.delete(oldest);
    }
  }

  function safeLog(level, message, meta = {}) {
    try {
      const token = readTokenSafe();
      const cleanedMeta = {};
      for (const [k, v] of Object.entries(meta || {})) {
        cleanedMeta[k] = typeof v === "string" ? scrubCredentials(v, token) : v;
      }
      log(level, scrubCredentials(message, token), cleanedMeta);
    } catch {}
  }

  function readTokenSafe() {
    try {
      const raw = getToken();
      return typeof raw === "string" ? raw.trim() : "";
    } catch {
      return "";
    }
  }

  function readConfigSafe() {
    try {
      return settings.normalizeNtfyNotify(getConfig());
    } catch {
      return settings.cloneDefaultNtfyNotify();
    }
  }

  function readLangSafe() {
    try {
      const lang = getLang();
      return typeof lang === "string" && lang ? lang : "en";
    } catch {
      return "en";
    }
  }

  function computeDestinationKey(endpointUrl, token) {
    return endpointUrl
      ? crypto
          .createHash("sha256")
          .update(JSON.stringify([endpointUrl, token]))
          .digest("hex")
      : "";
  }

  function readDeliveryContext() {
    const config = readConfigSafe();
    const token = readTokenSafe();
    const state = settings.readiness(config);
    const safeState = settings.isValidServerUrl(config.serverUrl)
      ? state
      : { ready: false, reason: "invalid-server-url", message: "Server URL is invalid", config };
    const destinationKey = safeState.ready
      ? computeDestinationKey(safeState.endpointUrl, token)
      : "";
    return { config, token, state: safeState, destinationKey };
  }

  function pruneRateWindow(currentNow) {
    const cutoff = currentNow - rateWindowMs;
    while (sendTimestamps.length && sendTimestamps[0] <= cutoff) {
      sendTimestamps.shift();
    }
  }

  function setLastError(nextError) {
    const prevKey = lastError ? `${lastError.code}:${lastError.message}` : "";
    const nextKey = nextError ? `${nextError.code}:${nextError.message}` : "";
    lastError = nextError;
    if (prevKey !== nextKey) {
      try {
        onStatusChange();
      } catch {}
    }
  }

  async function sendHttp(message, delivery) {
    if (typeof fetchImpl !== "function") {
      return { ok: false, errorClass: "network", error: "fetch is unavailable" };
    }
    const endpointUrl = delivery && delivery.state && delivery.state.endpointUrl;
    if (!endpointUrl) {
      return { ok: false, errorClass: "not-configured", error: "ntfy endpoint is not configured" };
    }

    const headers = {
      Title: encodeHeaderTitle(message.title),
      Priority: message.priority || "default",
      "Content-Type": "text/plain; charset=utf-8",
    };
    if (delivery.token) {
      headers.Authorization = `Bearer ${delivery.token}`;
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => {
            try {
              controller.abort();
            } catch {}
          }, timeoutMs)
        : null;

    try {
      const response = await fetchImpl(endpointUrl, {
        method: "POST",
        headers,
        body: message.body,
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (response && response.ok) {
        return { ok: true, status: response.status };
      }
      const status = response ? Number(response.status) : 0;
      const errorClass = classifyHttpStatus(status);
      const retryAfterMs = status === 429 ? retryAfterMsFrom(response.headers) : 0;
      return { ok: false, errorClass, status, retryAfterMs };
    } catch (err) {
      return {
        ok: false,
        errorClass: classifyTransportError(err),
        error: scrubCredentials(err && err.message ? err.message : String(err), delivery.token),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function settleItem(item, reason, res, extra = {}) {
    if (!item || item.settled) return;
    item.settled = true;
    inFlightKeys.delete(item.key);
    if (res && res.ok) {
      lastNotified.set(item.id, item.key);
      recordSentTurnKey(item.key);
      setLastError(null);
    } else if (
      res &&
      res.errorClass &&
      !["disabled", "stale-config", "not-configured"].includes(res.errorClass)
    ) {
      lastNotified.set(item.id, item.key);
      recordSentTurnKey(item.key);
      if (["unauthorized", "not-found", "rate-limited"].includes(res.errorClass)) {
        setLastError({ code: res.errorClass, message: res.error || res.errorClass, at: now() });
      }
      safeLog("warn", `ntfy push ${reason}`, {
        errorClass: res.errorClass,
        status: res.status || 0,
        error: res.error || "",
      });
    }
    if (typeof item.resolve === "function") {
      try {
        item.resolve({ ...res, ...extra });
      } catch {}
    }
  }

  async function drainQueue() {
    while (queue.length) {
      activeItem = queue.shift();
      const item = activeItem;
      const currentNow = now();
      pruneRateWindow(currentNow);

      const delivery = readDeliveryContext();
      if (delivery.destinationKey !== item.destinationKey) {
        settleItem(item, "cancelled (destination changed)", {
          ok: false,
          errorClass: "stale-config",
        });
        continue;
      }
      if (item.carriesOutput === true && delivery.config.outputMode !== "full") {
        settleItem(item, "cancelled (output disabled)", { ok: false, errorClass: "stale-config" });
        continue;
      }
      if (!delivery.state.ready) {
        settleItem(item, "cancelled (disabled)", { ok: false, errorClass: "disabled" });
        continue;
      }
      const interrupted = item.interrupted === true;
      if (
        (interrupted && !delivery.config.notifyOnError) ||
        (!interrupted && !delivery.config.notifyOnDone)
      ) {
        settleItem(item, "cancelled (event gate off)", { ok: false, errorClass: "disabled" });
        continue;
      }
      if (currentNow < rateLimitedUntil) {
        safeLog("warn", "ntfy rate-limited; dropped completion push without retry", {
          errorClass: "rate-limited",
        });
        settleItem(item, "dropped (server rate-limited)", {
          ok: false,
          errorClass: "rate-limited",
        });
        continue;
      }
      if (sendTimestamps.length >= maxPerMinute) {
        // Rate cap: drop excess completions beyond maxPerMinute with a generic log
        // (no session data) rather than bursting past 10 pushes/minute.
        safeLog("warn", "ntfy per-minute rate limit reached; dropped excess completion", {
          errorClass: "rate-limited",
        });
        settleItem(item, "dropped (per-minute rate limit)", {
          ok: false,
          errorClass: "rate-limited",
        });
        continue;
      }

      sendTimestamps.push(currentNow);
      const res = await sendHttp(item.message, delivery);
      if (res && res.errorClass === "rate-limited") {
        const waitMs = res.retryAfterMs > 0 ? res.retryAfterMs : rateWindowMs;
        rateLimitedUntil = now() + waitMs;
      }
      settleItem(
        item,
        res && res.ok ? "sent" : "failed",
        res || { ok: false, errorClass: "network" }
      );
    }
    activeItem = null;
  }

  function startDrain() {
    if (draining) return draining;
    draining = drainQueue()
      .catch((err) => {
        safeLog("warn", "ntfy drain failed", {
          error: err && err.message ? err.message : String(err),
        });
      })
      .finally(() => {
        activeItem = null;
        draining = null;
        if (queue.length) startDrain();
      });
    return draining;
  }

  function enqueue(item) {
    if (queue.length >= maxQueue) {
      safeLog("warn", "ntfy queue full; dropped completion", { errorClass: "queue-full" });
      return Promise.resolve({ ok: false, errorClass: "queue-full" });
    }
    return new Promise((resolve) => {
      inFlightKeys.add(item.key);
      queue.push({ ...item, settled: false, resolve });
      startDrain();
    });
  }

  async function drained() {
    while (draining || activeItem || queue.length) {
      if (!draining && queue.length) startDrain();
      if (draining) await draining;
    }
  }

  function prime(snapshot) {
    const sessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    for (const entry of sessions) {
      if (!entry || !entry.id || !isCompletion(entry)) continue;
      const key = dedupeKey(entry);
      lastNotified.set(entry.id, key);
      recordSentTurnKey(key);
    }
    primed = true;
  }

  function onSnapshot(snapshot) {
    const sessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    const config = readConfigSafe();
    const state = settings.readiness(config);
    const ready = state.ready === true && settings.isValidServerUrl(config.serverUrl);
    const priming = !primed;
    const seenIds = new Set();
    const toSend = [];

    for (const entry of sessions) {
      if (!entry || !entry.id) continue;
      seenIds.add(entry.id);
      if (!isCompletion(entry)) continue;
      const key = dedupeKey(entry);
      if (lastNotified.get(entry.id) === key || sentTurnKeys.has(key)) continue;
      if (inFlightKeys.has(key)) continue;
      if (priming || !ready) {
        lastNotified.set(entry.id, key);
        recordSentTurnKey(key);
        continue;
      }
      const interrupted = entry.badge === "interrupted";
      if ((interrupted && !config.notifyOnError) || (!interrupted && !config.notifyOnDone)) {
        lastNotified.set(entry.id, key);
        recordSentTurnKey(key);
        continue;
      }
      toSend.push({ entry, key, interrupted });
    }

    for (const id of Array.from(lastNotified.keys())) {
      if (!seenIds.has(id) && !queue.some((item) => item.id === id)) {
        lastNotified.delete(id);
      }
    }

    primed = true;
    if (!toSend.length || !ready) return;

    const token = readTokenSafe();
    const destinationKey = computeDestinationKey(state.endpointUrl, token);
    const lang = readLangSafe();
    const includeOutput = config.outputMode === "full";
    for (const { entry, key, interrupted } of toSend) {
      let message = null;
      try {
        message = buildCompletionMessage(entry, { lang, includeOutput });
      } catch (err) {
        safeLog("warn", "ntfy completion format threw", {
          error: err && err.message ? err.message : String(err),
        });
        continue;
      }
      if (!message) continue;
      void enqueue({
        id: entry.id,
        key,
        interrupted,
        carriesOutput: message.carriesOutput === true,
        destinationKey,
        message,
      });
    }
  }

  async function sendTest() {
    const config = readConfigSafe();
    const token = readTokenSafe();
    const urlCheck = settings.isValidServerUrl(config.serverUrl);
    if (!urlCheck) {
      return { status: "error", code: "invalid-server-url", message: "Server URL is invalid" };
    }
    if (!settings.isValidTopic(config.topic)) {
      return { status: "error", code: "missing-topic", message: "Topic is required" };
    }
    const endpointUrl = `${config.serverUrl}/${encodeURIComponent(config.topic)}`;
    const message = buildTestMessage({ lang: readLangSafe() });
    const res = await sendHttp(message, {
      config,
      token,
      state: { ready: true, endpointUrl },
    });
    if (res && res.ok) {
      setLastError(null);
      return { status: "ok" };
    }
    const code = (res && res.errorClass) || "network";
    if (["unauthorized", "not-found", "rate-limited"].includes(code)) {
      setLastError({ code, message: (res && res.error) || code, at: now() });
    }
    safeLog("warn", "ntfy test failed", {
      errorClass: code,
      error: res && res.error ? res.error : "",
    });
    return {
      status: "error",
      code,
      message: (res && res.error) || `ntfy request failed (${code})`,
    };
  }

  return {
    onSnapshot,
    prime,
    sendTest,
    drained,
    getLastError: () => lastError,
    _lastNotified: lastNotified,
    _sentTurnKeys: sentTurnKeys,
  };
}

module.exports = {
  DONE_BADGES,
  COMPLETION_EVENTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_QUEUE,
  DEFAULT_MAX_PER_MINUTE,
  DEFAULT_RATE_WINDOW_MS,
  isCompletion,
  dedupeKey,
  classifyHttpStatus,
  classifyTransportError,
  createNtfyNotifyClient,
};
