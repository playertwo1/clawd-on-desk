(function () {
  "use strict";

  // === i18n ===

  // The server injects the desktop language's pack into index.html as
  // window.__CLAWD_I18N__ before this script runs; resolveStrings() already
  // merged the en fallback, so a plain lookup is enough here (#1299 D).
  var I18N = window.__CLAWD_I18N__ || {};
  var AGENT_LABELS =
    window.__CLAWD_AGENT_LABELS__ && typeof window.__CLAWD_AGENT_LABELS__ === "object"
      ? window.__CLAWD_AGENT_LABELS__
      : {};

  function resolveAgentLabel(agentName, agentId, fallback) {
    if (typeof agentName === "string" && agentName.trim()) return agentName.trim();
    if (typeof agentId === "string" && agentId && Object.hasOwn(AGENT_LABELS, agentId)) {
      return AGENT_LABELS[agentId];
    }
    if (typeof agentId === "string" && agentId.trim()) return agentId.trim();
    return fallback || "Agent";
  }

  function t(key, vars) {
    var s = I18N[key] || key;
    if (vars) {
      for (var k in vars) {
        if (Object.hasOwn(vars, k)) s = s.split("{" + k + "}").join(String(vars[k]));
      }
    }
    return s;
  }

  // === Constants ===

  var STATE_CONFIG = {
    error: { icon: "error", color: "#f87171", priority: 0, labelKey: "stateError" },
    attention: { icon: "attention", color: "#f59e0b", priority: 1, labelKey: "stateAttention" },
    working: { icon: "working", color: "#22c55e", priority: 2, labelKey: "stateWorking" },
    executing: { icon: "working", color: "#22c55e", priority: 2, labelKey: "stateExecuting" },
    juggling: { icon: "juggling", color: "#22c55e", priority: 2, labelKey: "stateJuggling" },
    thinking: { icon: "thinking", color: "#60a5fa", priority: 3, labelKey: "stateThinking" },
    notification: {
      icon: "notification",
      color: "#d97757",
      priority: 4,
      labelKey: "stateNotification",
    },
    sweeping: { icon: "sweeping", color: "#9ca3af", priority: 5, labelKey: "stateSweeping" },
    carrying: { icon: "carrying", color: "#9ca3af", priority: 5, labelKey: "stateCarrying" },
    idle: { icon: "idle", color: "#9ca3af", priority: 6, labelKey: "stateIdle" },
    sleeping: { icon: "sleeping", color: "#a1a1aa", priority: 7, labelKey: "stateSleeping" },
  };

  var CONNECTION_STATES = {
    connected: { dot: "connected", textKey: "connConnected", color: "#22c55e" },
    connecting: { dot: "connecting", textKey: "connConnecting", color: "#f59e0b" },
    reconnecting: { dot: "reconnecting", textKey: "connReconnecting", color: "#f87171" },
    disconnected: { dot: "", textKey: "connDisconnected", color: "#8e95a4" },
    auth_failed: { dot: "", textKey: "connAuthFailed", color: "#f87171" },
  };

  var EVENT_LABEL_KEYS = {
    UserPromptSubmit: "eventUserPromptSubmit",
    PreToolUse: "eventPreToolUse",
    PostToolUse: "eventPostToolUse",
    PostToolUseFailure: "eventPostToolUseFailure",
    Stop: "eventStop",
    SessionStart: "eventSessionStart",
    SessionEnd: "eventSessionEnd",
    PermissionRequest: "eventPermissionRequest",
    Notification: "eventNotification",
    SubagentStart: "eventSubagentStart",
    SubagentStop: "eventSubagentStop",
  };

  var MAX_LOG_LINES = 200;
  var _logBuffer = [];
  var REDUCED_MOTION_STORAGE_KEY = "clawd-reduced-motion";
  var ALERTS_DISMISSED_KEY = "clawd-alerts-banner-dismissed";

  function readAlertsDismissed() {
    try {
      return localStorage.getItem(ALERTS_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  }

  function markAlertsDismissed() {
    try {
      localStorage.setItem(ALERTS_DISMISSED_KEY, "1");
    } catch {}
  }

  function readReducedMotionPref() {
    try {
      return localStorage.getItem(REDUCED_MOTION_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  function applyReducedMotionPref(enabled) {
    var on = !!enabled;
    if (on) document.documentElement.dataset.reducedMotion = "true";
    else delete document.documentElement.dataset.reducedMotion;
    try {
      if (on) localStorage.setItem(REDUCED_MOTION_STORAGE_KEY, "1");
      else localStorage.removeItem(REDUCED_MOTION_STORAGE_KEY);
    } catch {}
    return on;
  }

  // === Utilities ===

  function esc(str) {
    var d = document.createElement("div");
    d.textContent = str;
    return d.innerHTML;
  }

  function icon(name) {
    return (typeof ICONS !== "undefined" && ICONS[name]) || "";
  }

  function _shortPath(p) {
    if (!p) return "";
    var parts = p.split(/[/\\]/);
    return parts.length > 3 ? ".../" + parts.slice(-2).join("/") : p;
  }

  function formatAgo(ts) {
    if (!ts) return "";
    var sec = Math.floor((Date.now() - ts) / 1000);
    if (sec < 5) return t("timeJustNow");
    if (sec < 60) return t("timeSecondsAgo", { n: sec });
    if (sec < 3600) return t("timeMinutesAgo", { n: Math.floor(sec / 60) });
    return t("timeHoursAgo", { n: Math.floor(sec / 3600) });
  }

  function monotonicNow() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function formatWaitingAge(ms) {
    var sec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    if (sec < 5) return t("timeAppearedJustNow");
    if (sec < 60) return t("timeWaitedSeconds", { n: sec });
    if (sec < 3600) return t("timeWaitedMinutes", { n: Math.floor(sec / 60) });
    return t("timeWaitedHours", { n: Math.floor(sec / 3600) });
  }

  function normalizePermissionFeature(feature) {
    return {
      supported: !!(feature && feature.supported === true),
      enabled: !!(feature && feature.supported === true && feature.enabled === true),
    };
  }

  function eventLabel(eventName) {
    return EVENT_LABEL_KEYS[eventName] ? t(EVENT_LABEL_KEYS[eventName]) : eventName || "";
  }

  var EVENT_ICONS = {
    UserPromptSubmit: "💬",
    PreToolUse: "⚙️",
    PostToolUse: "✅",
    PostToolUseFailure: "❌",
    Stop: "🏁",
    StopFailure: "❌",
    SessionStart: "▶️",
    SessionEnd: "⏹️",
    PermissionRequest: "🔒",
    Notification: "🔔",
    SubagentStart: "🔀",
    SubagentStop: "🔀",
    AfterAgent: "✅",
    ApiError: "❌",
    Elicitation: "❓",
    WorktreeCreate: "🌿",
  };

  function eventIcon(eventName) {
    return EVENT_ICONS[eventName] || "●";
  }

  function log(msg) {
    var now = new Date();
    var ts = [now.getHours(), now.getMinutes(), now.getSeconds()]
      .map(function (n) {
        return String(n).padStart(2, "0");
      })
      .join(":");
    var line = "[" + ts + "] " + msg;
    _logBuffer.push(line);
    if (_logBuffer.length > MAX_LOG_LINES) _logBuffer.shift();
    var el = document.getElementById("settings-log-content");
    if (el) {
      var div = document.createElement("div");
      div.textContent = line;
      el.appendChild(div);
      el.scrollTop = el.scrollHeight;
      var toggle = document.getElementById("btn-toggle-log");
      if (toggle) toggle.textContent = t("settingsLogCount", { n: _logBuffer.length });
    }
  }

  function announceStatus(message, priority) {
    var announcer = window.ClawdLiveAnnouncer;
    if (announcer && typeof announcer.announce === "function") {
      announcer.announce(message, { priority: priority === "assertive" ? "assertive" : "polite" });
    }
  }

  function showToast(message, type, persist) {
    type = type || "info";
    announceStatus(message, type === "error" ? "assertive" : "polite");
    var container = document.getElementById("toast-container");
    var toast = document.createElement("div");
    toast.className = "toast " + type + (persist ? " toast-persist" : "");
    toast.textContent = message;
    if (persist) {
      var close = document.createElement("button");
      close.type = "button";
      close.className = "toast-close";
      close.textContent = "✕";
      if (close.setAttribute) close.setAttribute("aria-label", t("toastDismiss"));
      close.onclick = function () {
        toast.remove();
      };
      toast.appendChild(close);
    }
    container.appendChild(toast);
    if (!persist) {
      setTimeout(function () {
        toast.style.opacity = "0";
        toast.style.transition = "opacity 0.3s";
        setTimeout(function () {
          toast.remove();
        }, 300);
      }, 3000);
    }
  }

  // === NotificationManager ===

  class NotificationManager {
    constructor() {
      this.permission =
        "Notification" in window && typeof Notification.permission === "string"
          ? Notification.permission
          : "default";
      this.lastStates = new Map();
      this.activePermissionIds = new Set();
      this.pendingPermissionNotifications = new Map();
      this.fallbackPermissionNotifications = new Map();
    }

    getState() {
      if (!("Notification" in window)) return "unsupported";
      if (typeof Notification.permission === "string") {
        this.permission = Notification.permission;
      }
      return this.permission || "default";
    }

    requestPermission() {
      if (!("Notification" in window)) return Promise.resolve("unsupported");
      if (Notification.permission === "granted") {
        this.permission = "granted";
        return Promise.resolve("granted");
      }
      if (Notification.permission === "denied") {
        this.permission = "denied";
        return Promise.resolve("denied");
      }
      var self = this;
      try {
        return Promise.resolve(Notification.requestPermission())
          .then(function (p) {
            self.permission = p;
            return p;
          })
          .catch(function () {
            return self.permission;
          });
      } catch {
        return Promise.resolve(this.permission);
      }
    }

    onStateChange(sessionId, data) {
      if (this.permission !== "granted" || document.visibilityState === "visible") return;
      var prev = this.lastStates.get(sessionId);
      this.lastStates.set(sessionId, data.state);
      var s = data.state;
      var config = STATE_CONFIG[s];
      if (!config) return;
      var label = data.title || resolveAgentLabel(data.agentName, data.agentId, "Agent");
      var stateText = t(config.labelKey);
      if (s === "error" || s === "attention") {
        this._notify(stateText, label + " - " + stateText, s);
      } else if (
        (prev === "working" || prev === "executing" || prev === "thinking") &&
        s === "idle"
      ) {
        this._notify(
          t("notifyTaskCompleteTitle"),
          t("notifyTaskCompleteBody", { label: label }),
          "idle"
        );
      }
    }

    _notify(title, body, tag) {
      try {
        if (navigator.serviceWorker && navigator.serviceWorker.controller) {
          navigator.serviceWorker.ready.then(function (reg) {
            reg.showNotification(title, {
              body: body,
              tag: "clawd-" + (tag || "default"),
              icon: "/mobile/icons/icon-256.png",
            });
          });
        } else {
          new Notification(title, { body: body, tag: "clawd-" + (tag || "default") });
        }
      } catch {}
    }

    syncPermissionIds(ids) {
      var next = new Set(ids || []);
      var self = this;
      this.activePermissionIds.forEach(function (requestId) {
        if (!next.has(requestId)) self.dismissPermission(requestId);
      });
      next.forEach(function (requestId) {
        self.activePermissionIds.add(requestId);
      });
      this._closeInactiveServiceWorkerPermissionNotifications();
    }

    notifyPermission(requestId) {
      if (!requestId || this.activePermissionIds.has(requestId)) return false;
      this.activePermissionIds.add(requestId);
      if (this.permission !== "granted" || document.visibilityState === "visible") return false;

      var self = this;
      var attempt = {};
      var tag = "clawd-perm-" + requestId;
      this.pendingPermissionNotifications.set(requestId, attempt);

      try {
        if (navigator.serviceWorker && navigator.serviceWorker.controller) {
          navigator.serviceWorker.ready
            .then(function (reg) {
              if (
                !self.activePermissionIds.has(requestId) ||
                self.pendingPermissionNotifications.get(requestId) !== attempt
              )
                return;
              self.pendingPermissionNotifications.delete(requestId);
              return Promise.resolve(
                reg.showNotification(t("notifyPermissionTitle"), {
                  body: t("notifyPermissionBody"),
                  tag: tag,
                  icon: "/mobile/icons/icon-256.png",
                })
              ).then(function () {
                // The notification API may settle after a retract already tried
                // (and found nothing) to close. Re-check after the platform says
                // the notification landed so a late result cannot resurrect it.
                if (self.activePermissionIds.has(requestId)) return;
                if (!reg || typeof reg.getNotifications !== "function") return;
                return reg.getNotifications({ tag: tag }).then(function (notifications) {
                  (notifications || []).forEach(function (notif) {
                    try {
                      notif.close();
                    } catch {}
                  });
                });
              });
            })
            .catch(function () {});
        } else {
          if (
            !self.activePermissionIds.has(requestId) ||
            self.pendingPermissionNotifications.get(requestId) !== attempt
          )
            return false;
          self.pendingPermissionNotifications.delete(requestId);
          var notification = new Notification(t("notifyPermissionTitle"), {
            body: t("notifyPermissionBody"),
            tag: tag,
          });
          self.fallbackPermissionNotifications.set(requestId, notification);
        }
      } catch {
        this.pendingPermissionNotifications.delete(requestId);
        return false;
      }
      return true;
    }

    dismissPermission(requestId) {
      if (!requestId) return;
      this.activePermissionIds.delete(requestId);
      this.pendingPermissionNotifications.delete(requestId);

      var fallback = this.fallbackPermissionNotifications.get(requestId);
      this.fallbackPermissionNotifications.delete(requestId);
      try {
        if (fallback && typeof fallback.close === "function") fallback.close();
      } catch {}

      var tag = "clawd-perm-" + requestId;
      var self = this;
      try {
        if (navigator.serviceWorker && navigator.serviceWorker.ready) {
          navigator.serviceWorker.ready
            .then(function (reg) {
              if (self.activePermissionIds.has(requestId)) return [];
              if (!reg || typeof reg.getNotifications !== "function") return [];
              return reg.getNotifications({ tag: tag });
            })
            .then(function (notifications) {
              (notifications || []).forEach(function (notification) {
                try {
                  notification.close();
                } catch {}
              });
            })
            .catch(function () {});
        }
      } catch {}
    }

    clearPermissionNotifications() {
      var ids = new Set();
      this.activePermissionIds.forEach(function (id) {
        ids.add(id);
      });
      this.pendingPermissionNotifications.forEach(function (_attempt, id) {
        ids.add(id);
      });
      this.fallbackPermissionNotifications.forEach(function (_notification, id) {
        ids.add(id);
      });
      var self = this;
      ids.forEach(function (id) {
        self.dismissPermission(id);
      });
      this._closeInactiveServiceWorkerPermissionNotifications();
    }

    _closeInactiveServiceWorkerPermissionNotifications() {
      var self = this;
      try {
        if (!navigator.serviceWorker || !navigator.serviceWorker.ready) return;
        navigator.serviceWorker.ready
          .then(function (reg) {
            if (!reg || typeof reg.getNotifications !== "function") return [];
            return reg.getNotifications();
          })
          .then(function (notifications) {
            (notifications || []).forEach(function (notification) {
              var tag = notification && notification.tag;
              if (typeof tag !== "string" || tag.indexOf("clawd-perm-") !== 0) return;
              var requestId = tag.slice("clawd-perm-".length);
              if (!self.activePermissionIds.has(requestId)) {
                try {
                  notification.close();
                } catch {}
              }
            });
          })
          .catch(function () {});
      } catch {}
    }
  }

  // === ConnectionManager ===

  class ConnectionManager {
    constructor() {
      this.ws = null;
      this.config = null;
      this.reconnectDelay = 1000;
      this.maxReconnectDelay = 30000;
      this.reconnectTimer = null;
      this.state = "disconnected";
      this.retryCount = 0;
      this.authBlocked = false;
      this.onStateChange = null;
      this.onMessage = null;
      this.onDisconnected = null;
      this.onAccessReset = null;
      this.onShowPairing = null;
      this.onHidePairing = null;
      this._hiddenAt = 0;
      this.latestSwitches = 0;
      this.prevTried = false;
      this.backupPair = null;
      this.storageOk = false;
      this.pairWs = null;
      this._prepareCid();
      this._bindVisibility();
      this._bindStorage();
    }

    _prepareCid() {
      try {
        var cid = localStorage.getItem("clawd-cid-v2");
        if (!/^c_[A-Za-z0-9_-]{22}$/.test(cid || "")) {
          var bytes = new Uint8Array(16);
          window.crypto.getRandomValues(bytes);
          var binary = "";
          for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          cid =
            "c_" + window.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
          localStorage.setItem("clawd-cid-v2", cid);
          if (localStorage.getItem("clawd-cid-v2") !== cid)
            throw new Error("Storage verification failed");
        }
        this.cid = cid;
        this.storageOk = true;
      } catch {
        this.cid = null;
        this.storageOk = false;
      }
    }

    _readCredential() {
      try {
        var value = JSON.parse(localStorage.getItem("clawd-cred-v2") || "null");
        if (
          !value ||
          typeof value.host !== "string" ||
          !Number.isInteger(value.port) ||
          !/^d_[a-f0-9]{16}$/.test(value.deviceId) ||
          !Number.isInteger(value.gen) ||
          value.gen < 0 ||
          typeof value.token !== "string" ||
          !value.token ||
          !(value.prevToken === null || typeof value.prevToken === "string")
        )
          return null;
        if (this.config && (value.host !== this.config.host || value.port !== this.config.port))
          return null;
        return value;
      } catch {
        return null;
      }
    }

    _sameCredential(a, b) {
      return (
        !!a &&
        !!b &&
        a.host === b.host &&
        a.port === b.port &&
        a.deviceId === b.deviceId &&
        a.gen === b.gen &&
        a.token === b.token &&
        a.prevToken === b.prevToken
      );
    }

    _markMigrated() {
      try {
        if (localStorage.getItem("clawd-v2-migrated") !== "1")
          localStorage.setItem("clawd-v2-migrated", "1");
        return localStorage.getItem("clawd-v2-migrated") === "1";
      } catch {
        return false;
      }
    }

    _writeCredential(value) {
      try {
        localStorage.setItem("clawd-cred-v2", JSON.stringify(value));
        if (!this._sameCredential(this._readCredential(), value)) return false;
      } catch {
        return false;
      }
      this._markMigrated();
      return true;
    }

    start() {
      var location = window.location;
      var params = new URLSearchParams(location.search);
      this.config = {
        host: location.hostname,
        port: Number(location.port || (location.protocol === "https:" ? 443 : 80)),
      };
      this.backupPair = params.get("pair");
      var saved = this._readCredential();
      if (saved) {
        this._markMigrated();
        this.connect(saved);
      } else if (this.backupPair !== null) {
        this.rePair(this.backupPair);
      } else {
        var token = params.get("token");
        if (!token) {
          var migrated = true;
          try {
            migrated = localStorage.getItem("clawd-v2-migrated") === "1";
          } catch {}
          if (!migrated) {
            try {
              var entries = JSON.parse(localStorage.getItem("clawd-history") || "[]");
              var target = this.config;
              var entry = entries.find(function (item) {
                return item.host === target.host && Number(item.port) === target.port;
              });
              if (entry) token = entry.token;
            } catch {}
          }
        }
        if (token) this.connect({ host: this.config.host, port: this.config.port, token: token });
        else this._showPairing(t("pairPrompt"));
      }
    }

    connect(config) {
      this.config = config;
      this.authBlocked = false;
      clearTimeout(this.reconnectTimer);
      this._doConnect();
    }

    reconnectNow() {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.retryCount = 0;
      this.reconnectDelay = 1000;
      this.authBlocked = false;
      this.latestSwitches = 0;
      this.prevTried = false;
      var saved = this._readCredential();
      if (saved) {
        this.connect(saved);
        return;
      }
      if (this.config && (this.config.token || this.config.pair !== undefined)) {
        this._doConnect();
        return;
      }
      this.start();
    }

    hasActiveOrSavedSession() {
      return !!(
        this._readCredential() ||
        this.state === "connected" ||
        (this.ws && this.ws.readyState === WebSocket.OPEN)
      );
    }

    _buildWsUrl(query) {
      var scheme = window.location.protocol === "https:" ? "wss://" : "ws://";
      var host =
        this.config.host.indexOf(":") !== -1
          ? "[" + this.config.host.replace(/^\[|\]$/g, "") + "]"
          : this.config.host;
      var url = scheme + host + ":" + this.config.port + "/ws?" + query;
      if (this.storageOk) url += "&proto=2&cid=" + encodeURIComponent(this.cid);
      // iOS home-screen PWAs share Safari's UA; report the display mode so the
      // desktop device list can tell the two apart (#1299).
      var standalone =
        navigator.standalone === true ||
        (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
      if (standalone) url += "&mode=pwa";
      return url;
    }

    cancelTransactionalRePair() {
      var old = this.pairWs;
      this.pairWs = null;
      if (!old) return;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try {
        old.close(1000);
      } catch {}
    }

    startTransactionalRePair(code, callbacks) {
      var handle = this.verifyAndSwapPairing(code, callbacks);
      return !!(handle && handle.started);
    }

    showManualPairing() {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this._showPairing(t("pairPrompt"));
      var input = document.getElementById("pair-code");
      if (input && typeof input.focus === "function") input.focus();
    }

    verifyAndSwapPairing(code, callbacks) {
      var cb = callbacks || {};
      this.cancelTransactionalRePair();
      var normalized = String(code || "")
        .trim()
        .toUpperCase()
        .replace(/-/g, "");
      if (!normalized) {
        if (typeof cb.onError === "function") cb.onError(t("pairEmpty"));
        return { started: false, cancel: function () {} };
      }
      if (!this.config) {
        var loc = window.location;
        this.config = {
          host: loc.hostname,
          port: Number(loc.port || (loc.protocol === "https:" ? 443 : 80)),
        };
      }
      this._prepareCid();
      if (!this.storageOk || !this._markMigrated()) {
        if (typeof cb.onError === "function") cb.onError(t("storageError"));
        return { started: false, cancel: function () {} };
      }
      var url = this._buildWsUrl("pair=" + encodeURIComponent(normalized));
      var socket;
      try {
        socket = new WebSocket(url);
      } catch {
        log("Pair WS create failed");
        if (typeof cb.onError === "function") cb.onError(t("pairRetryLater"));
        return { started: false, cancel: function () {} };
      }
      this.pairWs = socket;
      var self = this;
      var settled = false;
      function finishError(message) {
        if (settled) return;
        settled = true;
        if (self.pairWs === socket) self.cancelTransactionalRePair();
        if (typeof cb.onError === "function") cb.onError(message);
      }
      socket.onopen = function () {};
      socket.onmessage = function (event) {
        if (socket !== self.pairWs || settled) return;
        try {
          var msg = JSON.parse(event.data);
          if (msg.type !== "token_rotate") return;
          if (
            !/^d_[a-f0-9]{16}$/.test(msg.deviceId) ||
            !Number.isInteger(msg.gen) ||
            msg.gen < 1 ||
            typeof msg.newToken !== "string" ||
            !msg.newToken
          )
            return;
          var saved = self._readCredential();
          var reuse = false;
          if (saved && saved.deviceId === msg.deviceId) {
            if (saved.token === msg.newToken) reuse = true;
            else if (msg.gen <= saved.gen) return;
          }
          var nextValue = reuse
            ? saved
            : {
                host: self.config.host,
                port: self.config.port,
                deviceId: msg.deviceId,
                gen: msg.gen,
                token: msg.newToken,
                prevToken: null,
              };
          if (!reuse && (!self._markMigrated() || !self._writeCredential(nextValue))) {
            finishError(t("pairStorageFail"));
            return;
          }
          settled = true;
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ type: "token_rotate_ack" }));
            } catch {}
          }
          self.cancelTransactionalRePair();
          self.config = nextValue;
          self.backupPair = null;
          self.latestSwitches = 0;
          self.prevTried = false;
          self.authBlocked = false;
          clearTimeout(self.reconnectTimer);
          self.reconnectTimer = null;
          log("Token rotated");
          if (typeof cb.onSuccess === "function") cb.onSuccess(nextValue);
          self._doConnect();
        } catch {}
      };
      socket.onclose = function (event) {
        if (socket !== self.pairWs || settled) return;
        var closeCode = event && event.code;
        if (closeCode === 4005) finishError(t("pairDeviceLimit"));
        else if (closeCode === 4004) finishError(t("pairInvalid"));
        else finishError(t("pairRetryLater"));
      };
      socket.onerror = function () {
        if (socket !== self.pairWs || settled) return;
        finishError(t("pairRetryLater"));
      };
      return {
        started: true,
        cancel: function () {
          if (settled) return;
          settled = true;
          if (self.pairWs === socket) self.cancelTransactionalRePair();
        },
      };
    }

    rePair(code) {
      this._prepareCid();
      if (!this.storageOk || !this._markMigrated()) {
        this._storageError();
        return;
      }
      try {
        localStorage.removeItem("clawd-cred-v2");
        if (localStorage.getItem("clawd-cred-v2") !== null)
          throw new Error("Storage verification failed");
      } catch {
        this._storageError();
        return;
      }
      this.backupPair = null;
      this.latestSwitches = 0;
      this.prevTried = false;
      this._setPairSubmitDisabled(true);
      this.connect({
        host: this.config.host,
        port: this.config.port,
        pair: String(code).trim().toUpperCase().replace(/-/g, ""),
      });
    }

    _selectCredential(prevAttempt) {
      var saved = this._readCredential();
      // Keep the one-shot previous token even while storage still holds the primary that failed.
      if (prevAttempt) {
        return {
          kind: "device",
          deviceId: prevAttempt.deviceId,
          token: prevAttempt.prevToken,
          prevAttempt: prevAttempt,
        };
      }
      if (this.config.pair !== undefined) return { kind: "pair", pair: this.config.pair };
      if (saved) {
        this.config = saved;
        return { kind: "device", deviceId: saved.deviceId, token: saved.token };
      }
      return { kind: "legacy", token: this.config.token };
    }

    _doConnect(prevAttempt) {
      if (!this.config || this.authBlocked) return;
      // Tear down callbacks first so events from an old socket cannot change this connection.
      var old = this.ws;
      if (old) {
        old.onopen = null;
        old.onmessage = null;
        old.onclose = null;
        old.onerror = null;
        try {
          old.close(1000);
        } catch {}
      }
      this._prepareCid();
      var used = this._selectCredential(prevAttempt);
      if (used.kind === "pair" && !this.storageOk) {
        this._storageError();
        return;
      }
      if (used.kind !== "pair" && !used.token) {
        this._showPairing(t("pairEmpty"));
        return;
      }
      this.used = used;
      var query =
        used.kind === "pair"
          ? "pair=" + encodeURIComponent(used.pair)
          : "token=" + encodeURIComponent(used.token);
      var url = this._buildWsUrl(query);
      this._setState("connecting");
      log("Connecting to " + this.config.host + ":" + this.config.port + "...");
      var socket;
      try {
        socket = new WebSocket(url);
      } catch {
        log("WS create failed");
        this._scheduleReconnect();
        return;
      }
      this.ws = socket;
      var self = this;
      var receivedSnapshot = false;
      socket.onopen = function () {
        // Open precedes server authentication; only a snapshot confirms a data connection.
      };
      socket.onmessage = function (event) {
        if (socket !== self.ws) return; // stale socket — ignore
        try {
          var msg = JSON.parse(event.data);
          if (msg.type === "token_rotate") {
            self._rotate(msg, used);
            return;
          }
          if (msg.type === "snapshot") {
            if (used.kind === "pair") return;
            self._snapshot(used, !receivedSnapshot);
            receivedSnapshot = true;
          }
          if (self.onMessage) self.onMessage(msg);
        } catch {}
      };
      socket.onclose = function (event) {
        if (socket !== self.ws) return; // stale socket — ignore
        self._handleClose(event, used);
      };
      socket.onerror = function () {};
    }

    _handleClose(event, used) {
      log("Disconnected (code: " + event.code + ")");
      if (event.code === 1008) {
        this._authFailed(used, event);
        return;
      }
      if (this.onDisconnected) this.onDisconnected();
      if (event.code === 4002) {
        this._doConnect();
        return;
      }
      if (event.code === 4004 || event.code === 4005) {
        this.backupPair = null;
        this.authBlocked = true;
        this._setState("auth_failed");
        this._showPairing(event.code === 4005 ? t("pairDeviceLimit") : t("pairInvalid"));
        return;
      }
      this._scheduleReconnect();
    }

    _rotate(msg, used) {
      if (
        !/^d_[a-f0-9]{16}$/.test(msg.deviceId) ||
        !Number.isInteger(msg.gen) ||
        msg.gen < 1 ||
        typeof msg.newToken !== "string" ||
        !msg.newToken
      )
        return;
      var saved = this._readCredential();
      // Reuse preserves a peer's saved generation and prevToken when it already stored this token (v3 §4.4).
      var reuse = false;
      if (used.kind === "device") {
        if (!saved || saved.deviceId !== used.deviceId) return;
        if (msg.deviceId !== used.deviceId || msg.gen <= saved.gen) return;
      } else if (used.kind === "legacy") {
        if (saved) {
          if (saved.deviceId !== msg.deviceId || saved.token !== msg.newToken) return;
          reuse = true;
        }
      } else {
        // This page's explicit pairing can replace another device so a stale peer cannot block it (v3 §4.4).
        if (saved && saved.deviceId === msg.deviceId) {
          if (saved.token === msg.newToken) reuse = true;
          else if (msg.gen <= saved.gen) return;
        }
      }
      var value = reuse
        ? saved
        : {
            host: this.config.host,
            port: this.config.port,
            deviceId: msg.deviceId,
            gen: msg.gen,
            token: msg.newToken,
            prevToken: used.kind === "device" ? used.token : null,
          };
      if (!reuse && !this._writeCredential(value)) {
        if (used.kind === "pair") {
          this.authBlocked = true;
          this._setState("auth_failed");
          this._showPairing(t("pairStorageFail"));
          this.ws.onclose = null;
          this.ws.close(1000);
        }
        return;
      }
      this.config = value;
      log("Token rotated");
      this.prevTried = false;
      this.send({ type: "token_rotate_ack" });
      this._doConnect();
    }

    _snapshot(used, firstSnapshot) {
      if (used.kind === "pair") return;
      if (used.prevAttempt) {
        var current = this._readCredential();
        if (this._sameCredential(current, used.prevAttempt)) {
          var restored = {
            host: current.host,
            port: current.port,
            deviceId: current.deviceId,
            gen: 0,
            token: used.token,
            prevToken: null,
          };
          if (this._writeCredential(restored)) this.config = restored;
        }
      }
      this.retryCount = 0;
      this.reconnectDelay = 1000;
      this.latestSwitches = 0;
      if (firstSnapshot) {
        this._setState("connected");
        log("Connected");
        showToast(t("toastConnected"), "success");
        var persisted = document.querySelectorAll(".toast-persist");
        for (var i = 0; i < persisted.length; i++) persisted[i].remove();
      }
      var saved = this._readCredential();
      if (
        used.kind === "device" &&
        saved &&
        saved.deviceId === used.deviceId &&
        saved.token === used.token
      ) {
        if (window.location.search) history.replaceState(null, "", window.location.pathname);
        this.backupPair = null;
      }
      var form = document.getElementById("pair-form");
      if (form) form.classList.add("hidden");
      var list = document.getElementById("session-list");
      if (list && list.classList) list.classList.remove("hidden");
      this._setPairSubmitDisabled(false);
      if (this.onHidePairing) this.onHidePairing();
    }

    _authFailed(used, event) {
      var saved = this._readCredential();
      // The primary already failed before a one-shot previous-token attempt.
      if (
        saved &&
        saved.token !== used.token &&
        this.latestSwitches < 3 &&
        !(used.prevAttempt && this._sameCredential(saved, used.prevAttempt))
      ) {
        this.latestSwitches++;
        this.config = saved;
        this._doConnect();
        return;
      }
      if (
        used.kind === "device" &&
        saved &&
        saved.deviceId === used.deviceId &&
        saved.prevToken &&
        !this.prevTried
      ) {
        this.prevTried = true;
        this._doConnect(saved);
        return;
      }
      this.authBlocked = true;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.cancelTransactionalRePair();
      if (this.onAccessReset) this.onAccessReset(event);
      this._setState("auth_failed");
      this._showPairing(t("credentialsInvalid"));
      if (this.backupPair !== null) this.rePair(this.backupPair);
    }

    _setState(state) {
      this.state = state;
      if (state === "auth_failed") log("Auth failed");
      if (this.onStateChange) this.onStateChange(state);
    }

    _setPairSubmitDisabled(disabled) {
      var btn = document.getElementById("pair-submit");
      if (!btn) {
        var form = document.getElementById("pair-form");
        if (form && form.querySelector) btn = form.querySelector('button[type="submit"]');
      }
      if (!btn) return;
      btn.disabled = !!disabled;
      if (btn.setAttribute) {
        if (disabled) btn.setAttribute("aria-busy", "true");
        else if (btn.removeAttribute) btn.removeAttribute("aria-busy");
      }
    }

    _showPairing(message) {
      var form = document.getElementById("pair-form");
      var hint = document.getElementById("pair-hint");
      var list = document.getElementById("session-list");
      if (form) form.classList.remove("hidden");
      if (list && list.classList) list.classList.add("hidden");
      if (hint) hint.textContent = message;
      this._setPairSubmitDisabled(false);
      if (this.onShowPairing) this.onShowPairing(message);
    }

    _storageError() {
      this._showPairing(t("storageError"));
    }

    send(data) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN)
        this.ws.send(typeof data === "string" ? data : JSON.stringify(data));
    }

    _scheduleReconnect() {
      if (!this.config || this.authBlocked) return;
      this.retryCount++;
      this._setPairSubmitDisabled(false);
      this._setState("reconnecting");
      // After initial retries, give actionable feedback without stopping retries.
      if (this.retryCount === 2) showToast(t("toastReconnecting"), "info", true);
      var self = this;
      this.reconnectTimer = setTimeout(function () {
        self.reconnectDelay = Math.min(self.reconnectDelay * 2, self.maxReconnectDelay);
        self._doConnect();
      }, this.reconnectDelay);
    }

    _bindStorage() {
      var self = this;
      window.addEventListener("storage", function (event) {
        if (event.key !== "clawd-cred-v2" || !self.config || !self.authBlocked) return;
        var saved = self._readCredential();
        if (!saved) return;
        self.config = saved;
        self.authBlocked = false;
        self.latestSwitches = 0;
        self.prevTried = false;
        self._doConnect();
      });
    }

    _bindVisibility() {
      var self = this;
      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState !== "visible") {
          self._hiddenAt = Date.now();
          return;
        }
        if (!self.config || self.authBlocked) return;
        var hiddenFor = self._hiddenAt ? Date.now() - self._hiddenAt : 0;
        // Background > 30s: force reconnect (zombie guard).
        if (hiddenFor < 30000 && self.ws && self.ws.readyState === WebSocket.OPEN) return;
        log("Page visible after " + Math.round(hiddenFor / 1000) + "s, reconnecting...");
        clearTimeout(self.reconnectTimer);
        self._doConnect();
      });
    }
  }

  // === Shared relative-time ticker ===

  class RelativeTimeTicker {
    constructor() {
      this.callbacks = new Set();
      var self = this;
      this.timer = setInterval(function () {
        if (document.visibilityState !== "visible") return;
        self.callbacks.forEach(function (callback) {
          try {
            callback();
          } catch {}
        });
      }, 1000);
    }

    register(callback) {
      this.callbacks.add(callback);
      var self = this;
      return function () {
        self.callbacks.delete(callback);
      };
    }
  }

  // === PermissionBanner ===

  class PermissionBanner {
    constructor(container, notifier, relativeTimeTicker) {
      this.container = container;
      this.notifier = notifier;
      this.records = new Map();
      this.feature = normalizePermissionFeature(null);
      this.featureKnown = false;
      this.disconnected = true;
      var self = this;
      this.unregisterTicker =
        relativeTimeTicker &&
        relativeTimeTicker.register(function () {
          self._updateRelativeTimes();
        });
      this.render();
    }

    setFeature(feature) {
      this.feature = normalizePermissionFeature(feature);
      this.featureKnown = true;
      if (!this.feature.enabled) {
        this.records.clear();
        this.notifier.syncPermissionIds([]);
      }
      this.render();
    }

    replace(feature, records, envelopeTimestamp) {
      this.feature = normalizePermissionFeature(feature);
      this.featureKnown = true;
      this.disconnected = false;
      var next = new Map();
      var list = this.feature.enabled && Array.isArray(records) ? records : [];
      for (var i = 0; i < list.length; i++) {
        var entry = this._makeEntry(list[i], envelopeTimestamp);
        if (entry) next.set(entry.record.requestId, entry);
      }
      this.notifier.syncPermissionIds(Array.from(next.keys()));
      this.records = next;
      this.render();
    }

    upsert(record, envelopeTimestamp) {
      if (!this.feature.supported || !this.feature.enabled) return false;
      var entry = this._makeEntry(record, envelopeTimestamp);
      if (!entry) return false;
      var requestId = entry.record.requestId;
      var isNew = !this.records.has(requestId);
      this.disconnected = false;
      this.records.set(requestId, entry);
      this.render();
      if (isNew) this.notifier.notifyPermission(requestId);
      return isNew;
    }

    retract(requestId) {
      if (!requestId || !this.records.has(requestId)) return false;
      this.records.delete(requestId);
      this.notifier.dismissPermission(requestId);
      this.render();
      return true;
    }

    setDisconnected(disconnected) {
      this.disconnected = disconnected === true;
      this.render();
    }

    clearForAccessReset() {
      this.records.clear();
      this.disconnected = true;
      this.notifier.clearPermissionNotifications();
      this.render();
    }

    _makeEntry(record, envelopeTimestamp) {
      if (
        !record ||
        typeof record !== "object" ||
        typeof record.requestId !== "string" ||
        !/^[0-9a-f]{32}$/.test(record.requestId)
      )
        return null;
      var presentedAt = Number(record.presentedAt);
      var serverNow = Number(envelopeTimestamp);
      if (!Number.isFinite(presentedAt)) presentedAt = Number.isFinite(serverNow) ? serverNow : 0;
      if (!Number.isFinite(serverNow)) serverNow = presentedAt;
      return {
        record: {
          requestId: String(record.requestId),
          agentId: String(record.agentId || ""),
          agentName: String(record.agentName || ""),
          toolName: String(record.toolName || ""),
          summary: String(record.summary || ""),
          folder: String(record.folder || ""),
          presentedAt: presentedAt,
        },
        ageAtReceipt: Math.max(0, serverNow - presentedAt),
        receivedAt: monotonicNow(),
      };
    }

    _stateName() {
      if (!this.featureKnown) return "unknown";
      if (!this.feature.supported) return "unsupported";
      if (!this.feature.enabled) return "disabled";
      if (this.disconnected) return "stale";
      if (this.records.size === 0) return "empty";
      return "pending";
    }

    render() {
      var state = this._stateName();
      this.container.className = "permission-banner-container permission-state-" + state;
      this.container.setAttribute("data-state", state);
      this.container.classList.remove("hidden");

      if (state === "unknown") {
        this.container.classList.add("hidden");
        this.container.innerHTML = "";
        return;
      }

      if (state === "unsupported") {
        this.container.innerHTML =
          '<div class="permission-state-message">' + t("permUnsupported") + "</div>";
        return;
      }
      if (state === "disabled") {
        this.container.innerHTML =
          '<div class="permission-state-message">' + t("permDisabled") + "</div>";
        return;
      }
      if (this.records.size === 0) {
        this.container.innerHTML =
          '<div class="permission-state-message">' +
          (state === "stale" ? t("permStale") : t("permEmpty")) +
          "</div>";
        return;
      }

      var html =
        '<div class="permission-section-label">' +
        t("permPendingCount", { n: this.records.size }) +
        "</div>";
      if (this.disconnected)
        html += '<div class="permission-stale-note">' + t("permStaleNote") + "</div>";
      this.records.forEach(function (entry) {
        var record = entry.record;
        html += '<article class="permission-card">';
        html +=
          '<div class="permission-card-header"><span class="permission-agent">' +
          esc(resolveAgentLabel(record.agentName, record.agentId, "AGENT")) +
          "</span>";
        html +=
          '<span class="permission-readonly-badge">' + t("permReadonlyBadge") + "</span></div>";
        html +=
          '<div class="permission-tool">' +
          esc(record.toolName || t("permFallbackTool")) +
          "</div>";
        if (record.summary)
          html += '<div class="permission-summary">' + esc(record.summary) + "</div>";
        html += '<div class="permission-card-meta">';
        if (record.folder)
          html += '<span class="permission-folder">' + esc(record.folder) + "</span>";
        html +=
          '<span class="permission-time" aria-live="off" aria-hidden="true" data-permission-id="' +
          esc(record.requestId) +
          '">' +
          formatWaitingAge(entry.ageAtReceipt) +
          "</span></div>";
        html += '<div class="permission-notice">' + t("permHandleOnDesktop") + "</div></article>";
      });
      this.container.innerHTML = html;
    }

    _updateRelativeTimes() {
      var self = this;
      var now = monotonicNow();
      var elements = this.container.querySelectorAll(".permission-time[data-permission-id]");
      for (var i = 0; i < elements.length; i++) {
        var requestId = elements[i].getAttribute("data-permission-id");
        var entry = self.records.get(requestId);
        if (entry)
          elements[i].textContent = formatWaitingAge(
            entry.ageAtReceipt + Math.max(0, now - entry.receivedAt)
          );
      }
    }
  }

  // === SessionRenderer ===

  class SessionRenderer {
    constructor(container, relativeTimeTicker, actions) {
      this.container = container;
      this.sessions = new Map();
      this.staleTimer = null;
      this.expandedSet = new Set();
      this.loading = true;
      this.disconnected = false;
      this.pairing = false;
      this.viewMode = "loading";
      this._renderedMode = null;
      this._listHeaderEl = null;
      this._cardNodes = new Map();
      this._actions = actions || {};
      this._refocusSid = null;
      var self = this;
      this.unregisterTicker = relativeTimeTicker.register(function () {
        self._updateRelativeTimes();
      });
      this.render();
    }

    setActions(actions) {
      this._actions = actions || {};
    }

    setPairing(pairing) {
      this.pairing = pairing === true;
      this.render();
    }

    getViewMode() {
      if (this.pairing) return "pairing";
      if (this.sessions.size > 0) return "sessions_list";
      if (this.loading) return "loading";
      if (this.disconnected) return "offline_empty";
      return "connected_empty";
    }

    setLoading(loading) {
      this.loading = loading === true;
      this.render();
    }

    setDisconnected(disconnected) {
      this.disconnected = disconnected === true;
      this.render();
    }

    updateFromSnapshot(sessions) {
      this.loading = false;
      this.disconnected = false;
      this.pairing = false;
      this.sessions.clear();
      for (var sid in sessions) {
        if (Object.hasOwn(sessions, sid)) this.sessions.set(sid, sessions[sid]);
      }
      this.render();
    }

    updateState(sessionId, data) {
      this.loading = false;
      this.disconnected = false;
      this.pairing = false;
      var existing = this.sessions.get(sessionId) || {};
      var merged = {};
      for (var k in existing) {
        if (Object.hasOwn(existing, k)) merged[k] = existing[k];
      }
      for (var k2 in data) {
        if (Object.hasOwn(data, k2)) merged[k2] = data[k2];
      }
      this.sessions.set(sessionId, merged);
      this.render();
    }

    removeSession(sessionId) {
      var removedNode = this._cardNodes.get(sessionId);
      var removedHadFocus = false;
      var focusHelper = window.ClawdOverlayFocus;
      if (removedNode && removedNode.card) {
        if (focusHelper && typeof focusHelper.containsActiveElement === "function") {
          removedHadFocus = focusHelper.containsActiveElement(removedNode.card, document);
        } else if (document.activeElement && typeof removedNode.card.contains === "function") {
          removedHadFocus = removedNode.card.contains(document.activeElement);
        }
      }
      var fallbackSid = null;
      if (removedHadFocus) {
        var currentOrder = this._getSortedEntries();
        var removedIndex = -1;
        for (var idx = 0; idx < currentOrder.length; idx++) {
          if (currentOrder[idx][0] === sessionId) {
            removedIndex = idx;
            break;
          }
        }
        if (removedIndex !== -1) {
          if (removedIndex + 1 < currentOrder.length) {
            fallbackSid = currentOrder[removedIndex + 1][0];
          } else if (removedIndex - 1 >= 0) {
            fallbackSid = currentOrder[removedIndex - 1][0];
          }
        }
      }
      this.sessions.delete(sessionId);
      this.expandedSet.delete(sessionId);
      this.render();
      if (removedHadFocus) {
        var nextNode = fallbackSid ? this._cardNodes.get(fallbackSid) : null;
        var candidates = [];
        if (nextNode && nextNode.footerBtn) candidates.push(nextNode.footerBtn);
        candidates.push("#session-list", "#tab-sessions");
        if (focusHelper && typeof focusHelper.focusFirstTarget === "function") {
          focusHelper.focusFirstTarget(candidates, document);
        } else if (
          nextNode &&
          nextNode.footerBtn &&
          typeof nextNode.footerBtn.focus === "function"
        ) {
          nextNode.footerBtn.focus();
        } else {
          var tab = document.getElementById("tab-sessions");
          if (tab && typeof tab.focus === "function") tab.focus();
        }
      }
    }
    toggleExpand(sid) {
      var wasExpanded = this.expandedSet.has(sid);
      if (wasExpanded) this.expandedSet.delete(sid);
      else this.expandedSet.add(sid);
      this._animatingSid = sid;
      this._refocusSid = sid;
      this.render();
    }

    _getSortedEntries() {
      var entries = [];
      this.sessions.forEach(function (v, k) {
        entries.push([k, v]);
      });
      entries.sort(function (a, b) {
        var pa = (STATE_CONFIG[a[1].state] || STATE_CONFIG.idle).priority;
        var pb = (STATE_CONFIG[b[1].state] || STATE_CONFIG.idle).priority;
        return pa - pb;
      });
      return entries;
    }

    _supportsDomReconcile() {
      return (
        this.container &&
        typeof this.container.insertBefore === "function" &&
        typeof this.container.removeChild === "function" &&
        typeof document !== "undefined" &&
        typeof document.createElement === "function"
      );
    }

    _resetDomCache() {
      this._cardNodes.clear();
      this._listHeaderEl = null;
    }

    render() {
      var self = this;
      var mode = this.getViewMode();
      this.viewMode = mode;

      if (this.container && this.container.classList) {
        this.container.classList.toggle("hidden", mode === "pairing");
      }

      if (mode === "pairing") {
        this._renderedMode = mode;
        return;
      }

      if (mode === "loading") {
        this._resetDomCache();
        this._renderedMode = mode;
        this.container.innerHTML =
          '<div class="empty-state loading-state" role="status"><div class="empty-icon">' +
          icon("paw") +
          "</div>" +
          '<div class="empty-text">' +
          t("sessionsLoadingTitle") +
          "</div>" +
          '<div class="empty-hint">' +
          t("sessionsLoadingHint") +
          "</div></div>";
        return;
      }

      if (mode === "offline_empty") {
        this._resetDomCache();
        this._renderedMode = mode;
        this.container.innerHTML =
          '<div class="empty-state offline-empty-state" role="status"><div class="empty-icon">' +
          icon("paw") +
          "</div>" +
          '<div class="empty-text">' +
          t("sessionsOfflineEmptyTitle") +
          "</div>" +
          '<div class="empty-hint">' +
          t("sessionsOfflineEmptyHint") +
          "</div>" +
          '<div class="empty-state-actions">' +
          '<button type="button" class="primary-btn" id="btn-empty-reconnect">' +
          t("settingsReconnect") +
          "</button>" +
          '<button type="button" class="secondary-btn" id="btn-empty-settings">' +
          t("sessionsOpenSettingsBtn") +
          "</button>" +
          "</div></div>";
        var reconnectBtn =
          (this.container.querySelector && this.container.querySelector("#btn-empty-reconnect")) ||
          document.getElementById("btn-empty-reconnect");
        if (reconnectBtn) {
          reconnectBtn.addEventListener("click", function () {
            if (self._actions && typeof self._actions.onReconnect === "function") {
              self._actions.onReconnect();
            }
          });
        }
        var settingsBtn =
          (this.container.querySelector && this.container.querySelector("#btn-empty-settings")) ||
          document.getElementById("btn-empty-settings");
        if (settingsBtn) {
          settingsBtn.addEventListener("click", function () {
            if (self._actions && typeof self._actions.onOpenSettings === "function") {
              self._actions.onOpenSettings();
            }
          });
        }
        return;
      }

      if (mode === "connected_empty") {
        this._resetDomCache();
        this._renderedMode = mode;
        this.container.innerHTML =
          '<div class="empty-state connected-empty-state"><div class="empty-icon">' +
          icon("paw") +
          "</div>" +
          '<div class="empty-text">' +
          t("sessionsConnectedEmptyTitle") +
          "</div>" +
          '<div class="empty-hint">' +
          t("sessionsConnectedEmptyHint") +
          "</div></div>";
        return;
      }

      var entries = this._getSortedEntries();
      if (this._supportsDomReconcile()) {
        this._reconcileSessionList(entries);
        this._renderedMode = mode;
        return;
      }

      this._resetDomCache();
      this._renderedMode = mode;
      var html = "";
      if (this.disconnected) {
        html +=
          '<div class="session-stale-banner" role="status">' + t("sessionsStaleBanner") + "</div>";
        html +=
          '<div class="section-header"><div class="section-label">' +
          t("sessionsActiveCount", { n: entries.length }) +
          "</div>" +
          '<span class="stale-pill">' +
          t("sessionsStaleBadge") +
          "</span></div>";
      } else {
        html +=
          '<div class="section-label">' +
          t("sessionsActiveCount", { n: entries.length }) +
          "</div>";
      }
      for (var i = 0; i < entries.length; i++)
        html += this._renderCard(entries[i][0], entries[i][1]);
      this.container.innerHTML = html;
      this.container.querySelectorAll("button.card-footer").forEach(function (el) {
        el.addEventListener("click", function () {
          self.toggleExpand(this.getAttribute("data-sid"));
        });
      });
      if (this._refocusSid) {
        var refocusSid = this._refocusSid;
        this._refocusSid = null;
        this.container.querySelectorAll("button.card-footer").forEach(function (btn) {
          if (btn.getAttribute("data-sid") === refocusSid && typeof btn.focus === "function")
            btn.focus();
        });
      }
      if (this._animatingSid) {
        var animatingSid = this._animatingSid;
        this._animatingSid = null;
        if (this.expandedSet.has(animatingSid)) {
          var cards = this.container.querySelectorAll(".session-card");
          cards.forEach(function (card) {
            var footer = card.querySelector("button.card-footer");
            if (footer && footer.getAttribute("data-sid") === animatingSid) {
              var eh = card.querySelector(".event-history");
              if (eh)
                requestAnimationFrame(function () {
                  eh.classList.add("show");
                });
            }
          });
        }
      }
    }

    _renderListHeaderHtml(count) {
      if (this.disconnected) {
        return (
          '<div class="session-stale-banner" role="status">' +
          t("sessionsStaleBanner") +
          "</div>" +
          '<div class="section-header"><div class="section-label">' +
          t("sessionsActiveCount", { n: count }) +
          "</div>" +
          '<span class="stale-pill">' +
          t("sessionsStaleBadge") +
          "</span></div>"
        );
      }
      return '<div class="section-label">' + t("sessionsActiveCount", { n: count }) + "</div>";
    }

    _createCardRecord(sid) {
      var self = this;
      var card = document.createElement("div");
      card.className = "session-card";
      card.setAttribute("data-sid", sid);

      var body = document.createElement("div");
      body.className = "card-body";
      card.appendChild(body);

      var footerBtn = document.createElement("button");
      footerBtn.type = "button";
      footerBtn.className = "card-footer";
      footerBtn.setAttribute("data-sid", sid);
      footerBtn.addEventListener("click", function () {
        self.toggleExpand(sid);
      });

      var staticFooter = document.createElement("div");
      staticFooter.className = "card-footer card-footer-static";
      staticFooter.innerHTML =
        '<span class="footer-events">' +
        icon("activity") +
        "<span>" +
        t("noRecentEvents") +
        "</span></span>";

      var eventsHost = document.createElement("div");
      eventsHost.className = "event-history";

      return {
        sid: sid,
        card: card,
        body: body,
        footerBtn: footerBtn,
        staticFooter: staticFooter,
        eventsHost: eventsHost,
        hasEvents: null,
        lastBodyHtml: null,
        lastEventsHtml: null,
      };
    }

    _updateCardRecord(record, s) {
      var sid = record.sid;
      var config = STATE_CONFIG[s.state] || STATE_CONFIG.idle;
      var isExpanded = this.expandedSet.has(sid);
      var events = s.recentEvents || [];
      var stateKey = s.state || "idle";
      var agentLabel = resolveAgentLabel(s.agentName, s.agentId, "agent").toUpperCase();
      var sessionTitle = s.title || "";

      record.card.classList.toggle("stale", this.disconnected);

      var bodyHtml =
        '<div class="card-header"><div class="card-agent"><div class="agent-dot"></div>' +
        '<span class="agent-name">' +
        esc(agentLabel) +
        "</span></div>" +
        '<span class="state-badge ' +
        stateKey +
        '">' +
        t(config.labelKey) +
        "</span></div>";
      if (sessionTitle) bodyHtml += '<div class="card-title">' + esc(sessionTitle) + "</div>";
      bodyHtml += '<div class="card-meta">';
      if (s.basename) {
        bodyHtml +=
          '<span class="meta-item mono">' +
          icon("folder") +
          "<span>" +
          esc(s.basename) +
          "</span></span>";
      }
      if (s.updatedAt) {
        bodyHtml +=
          (s.basename ? '<span class="meta-sep">&middot;</span>' : "") +
          '<span class="meta-item meta-time" data-ts="' +
          s.updatedAt +
          '">' +
          formatAgo(s.updatedAt) +
          "</span>";
      }
      bodyHtml += "</div>";
      bodyHtml += '<div class="card-divider"></div>';
      if (record.lastBodyHtml !== bodyHtml) {
        record.body.innerHTML = bodyHtml;
        record.lastBodyHtml = bodyHtml;
      }

      if (events.length) {
        var panelId = "events-" + encodeURIComponent(String(sid)).replace(/[^A-Za-z0-9_-]/g, "_");
        record.footerBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
        record.footerBtn.setAttribute("aria-controls", panelId);
        var footerHtml =
          '<span class="footer-events">' +
          icon("activity") +
          "<span>" +
          t("recentEvents") +
          "</span>" +
          '<span class="event-count">' +
          events.length +
          "</span></span>" +
          '<span class="footer-chevron" aria-hidden="true">' +
          (isExpanded ? icon("collapse") : icon("expand")) +
          "</span>";
        if (record.footerBtn.innerHTML !== footerHtml) {
          record.footerBtn.innerHTML = footerHtml;
        }
        record.eventsHost.setAttribute("id", panelId);
        var animate = this._animatingSid === sid;
        var shouldShowImmediately = isExpanded && !animate;
        record.eventsHost.classList.toggle("show", shouldShowImmediately);
        var timelineHtml = this._renderEventTimelineHtml(events);
        if (record.lastEventsHtml !== timelineHtml) {
          record.eventsHost.innerHTML = timelineHtml;
          record.lastEventsHtml = timelineHtml;
        }
        if (record.hasEvents !== true) {
          if (record.staticFooter.parentNode === record.card) {
            record.card.removeChild(record.staticFooter);
          }
          if (record.footerBtn.parentNode !== record.card) {
            record.card.appendChild(record.footerBtn);
          }
          if (record.eventsHost.parentNode !== record.card) {
            record.card.appendChild(record.eventsHost);
          }
          record.hasEvents = true;
        }
        if (animate && isExpanded) {
          var eh = record.eventsHost;
          requestAnimationFrame(function () {
            eh.classList.add("show");
          });
        }
      } else if (record.hasEvents !== false) {
        if (record.footerBtn.parentNode === record.card) {
          record.card.removeChild(record.footerBtn);
        }
        if (record.eventsHost.parentNode === record.card) {
          record.card.removeChild(record.eventsHost);
        }
        if (record.staticFooter.parentNode !== record.card) {
          record.card.appendChild(record.staticFooter);
        }
        record.hasEvents = false;
      }
    }

    _reconcileSessionList(entries) {
      if (this._renderedMode !== "sessions_list" || !this._listHeaderEl) {
        this.container.innerHTML = "";
        this._resetDomCache();
        this._listHeaderEl = document.createElement("div");
        this._listHeaderEl.className = "session-list-header";
        this.container.appendChild(this._listHeaderEl);
      }

      var headerHtml = this._renderListHeaderHtml(entries.length);
      if (this._listHeaderEl.innerHTML !== headerHtml) {
        this._listHeaderEl.innerHTML = headerHtml;
      }

      var activeIds = new Set();
      for (var i = 0; i < entries.length; i++) activeIds.add(entries[i][0]);

      this._cardNodes.forEach((existingRecord, existingSid) => {
        if (!activeIds.has(existingSid)) {
          if (existingRecord.card.parentNode === this.container) {
            this.container.removeChild(existingRecord.card);
          }
          this._cardNodes.delete(existingSid);
        }
      });

      var cursor = this._listHeaderEl.nextSibling || null;
      for (var j = 0; j < entries.length; j++) {
        var sid = entries[j][0];
        var s = entries[j][1];
        var record = this._cardNodes.get(sid);
        if (!record) {
          record = this._createCardRecord(sid);
          this._cardNodes.set(sid, record);
        }
        this._updateCardRecord(record, s);
        if (record.card !== cursor) {
          this.container.insertBefore(record.card, cursor);
        } else {
          cursor = cursor.nextSibling || null;
        }
      }

      if (this._refocusSid) {
        var refocusRecord = this._cardNodes.get(this._refocusSid);
        this._refocusSid = null;
        if (
          refocusRecord &&
          refocusRecord.footerBtn &&
          document.activeElement !== refocusRecord.footerBtn &&
          typeof refocusRecord.footerBtn.focus === "function"
        ) {
          refocusRecord.footerBtn.focus();
        }
      }
      this._animatingSid = null;
    }

    _renderEventTimelineHtml(events) {
      var html = '<div class="event-timeline">';
      for (var i = 0; i < events.length; i++) {
        var ev = events[i];
        var c = STATE_CONFIG[ev.state] || STATE_CONFIG.idle;
        html +=
          '<div class="event-row"><div class="event-dot" style="background:' + c.color + '"></div>';
        html += '<div class="event-line" style="background:' + c.color + '"></div>';
        html += '<span class="event-icon">' + eventIcon(ev.event) + "</span>";
        html += '<span class="event-label">' + esc(eventLabel(ev.event)) + "</span>";
        html +=
          '<span class="event-time" data-ts="' + ev.at + '">' + formatAgo(ev.at) + "</span></div>";
      }
      html += "</div>";
      return html;
    }

    _renderCard(sid, s) {
      var config = STATE_CONFIG[s.state] || STATE_CONFIG.idle;
      var isExpanded = this.expandedSet.has(sid);
      var events = s.recentEvents || [];
      var stateKey = s.state || "idle";
      var agentLabel = resolveAgentLabel(s.agentName, s.agentId, "agent").toUpperCase();
      var sessionTitle = s.title || "";
      var html = '<div class="session-card' + (this.disconnected ? " stale" : "") + '">';
      html += '<div class="card-header"><div class="card-agent"><div class="agent-dot"></div>';
      html += '<span class="agent-name">' + esc(agentLabel) + "</span></div>";
      html += '<span class="state-badge ' + stateKey + '">' + t(config.labelKey) + "</span></div>";
      if (sessionTitle) html += '<div class="card-title">' + esc(sessionTitle) + "</div>";
      html += '<div class="card-meta">';
      if (s.basename) {
        html +=
          '<span class="meta-item mono">' +
          icon("folder") +
          "<span>" +
          esc(s.basename) +
          "</span></span>";
      }
      if (s.updatedAt) {
        html +=
          (s.basename ? '<span class="meta-sep">&middot;</span>' : "") +
          '<span class="meta-item meta-time" data-ts="' +
          s.updatedAt +
          '">' +
          formatAgo(s.updatedAt) +
          "</span>";
      }
      html += "</div>";
      html += '<div class="card-divider"></div>';
      if (events.length) {
        var panelId = "events-" + encodeURIComponent(String(sid)).replace(/[^A-Za-z0-9_-]/g, "_");
        html +=
          '<button type="button" class="card-footer" data-sid="' +
          esc(sid) +
          '" aria-expanded="' +
          (isExpanded ? "true" : "false") +
          '" aria-controls="' +
          panelId +
          '">';
        html +=
          '<span class="footer-events">' +
          icon("activity") +
          "<span>" +
          t("recentEvents") +
          "</span>";
        html += '<span class="event-count">' + events.length + "</span></span>";
        html +=
          '<span class="footer-chevron" aria-hidden="true">' +
          (isExpanded ? icon("collapse") : icon("expand")) +
          "</span></button>";
        html += this._renderEvents(events, isExpanded, this._animatingSid === sid, panelId);
      } else {
        html +=
          '<div class="card-footer card-footer-static"><span class="footer-events">' +
          icon("activity") +
          "<span>" +
          t("noRecentEvents") +
          "</span></span></div>";
      }
      html += "</div>";
      return html;
    }

    _renderEvents(events, expanded, animate, panelId) {
      var showClass = expanded && !animate ? " show" : "";
      var idAttr = panelId ? ' id="' + panelId + '"' : "";
      var html =
        '<div class="event-history' + showClass + '"' + idAttr + '><div class="event-timeline">';
      for (var i = 0; i < events.length; i++) {
        var ev = events[i];
        var c = STATE_CONFIG[ev.state] || STATE_CONFIG.idle;
        html +=
          '<div class="event-row"><div class="event-dot" style="background:' + c.color + '"></div>';
        html += '<div class="event-line" style="background:' + c.color + '"></div>';
        html += '<span class="event-icon">' + eventIcon(ev.event) + "</span>";
        html += '<span class="event-label">' + esc(eventLabel(ev.event)) + "</span>";
        html +=
          '<span class="event-time"' +
          (ev.at ? ' data-ts="' + ev.at + '"' : "") +
          ">" +
          formatAgo(ev.at) +
          "</span></div>";
      }
      return html + "</div></div>";
    }

    _updateRelativeTimes() {
      var els = this.container.querySelectorAll(".event-time[data-ts], .meta-time[data-ts]");
      for (var i = 0; i < els.length; i++) {
        var ts = parseInt(els[i].getAttribute("data-ts"), 10);
        if (!Number.isNaN(ts)) els[i].textContent = formatAgo(ts);
      }
    }

    startStaleCleanup() {
      var self = this;
      this.staleTimer = setInterval(function () {
        var changed = false;
        self.sessions.forEach(function (s, sid) {
          if (s.state === "sleeping") {
            self.sessions.delete(sid);
            changed = true;
          }
        });
        if (changed) self.render();
      }, 15000);
    }
  }

  // === SettingsRenderer ===

  class SettingsRenderer {
    constructor(container) {
      this.container = container;
      this._rendered = false;
      this._notifier = null;
      this._actions = null;
    }

    _notificationStatusLabel(state) {
      if (state === "granted") return t("alertsStatusEnabled");
      if (state === "denied") return t("alertsStatusBlocked");
      if (state === "unsupported") return t("alertsStatusUnsupported");
      return t("alertsStatusOff");
    }

    updateNotifications(notifier) {
      if (notifier) this._notifier = notifier;
      if (!this._rendered) return;
      var state =
        this._notifier && typeof this._notifier.getState === "function"
          ? this._notifier.getState()
          : "Notification" in window
            ? Notification.permission
            : "unsupported";
      var statusEl = document.getElementById("settings-notif-status");
      var nextLabel = this._notificationStatusLabel(state);
      if (statusEl) {
        var prevLabel = statusEl.textContent;
        statusEl.textContent = nextLabel;
        if (prevLabel !== nextLabel) {
          announceStatus(nextLabel);
        }
      }
      var enableBtn = document.getElementById("btn-settings-enable-alerts");
      if (enableBtn && enableBtn.classList) {
        enableBtn.classList.toggle("hidden", state !== "default");
      }
    }

    updateConnection(connection) {
      if (!this._rendered) {
        this.render(connection, this._notifier, this._actions);
        return;
      }
      var st = connection.state;
      var stCfg = CONNECTION_STATES[st] || CONNECTION_STATES.disconnected;
      var dot = this.container.querySelector
        ? this.container.querySelector(".conn-status-dot")
        : null;
      var text = this.container.querySelector
        ? this.container.querySelector(".conn-status-text")
        : null;
      var addr = this.container.querySelector
        ? this.container.querySelector(".conn-status-addr")
        : null;
      if (dot) dot.className = "conn-status-dot" + (stCfg.dot ? " " + stCfg.dot : "");
      if (text) text.textContent = t(stCfg.textKey);
      if (addr) {
        addr.textContent = connection.config
          ? connection.config.host + ":" + connection.config.port
          : "";
        if (addr.classList) addr.classList.toggle("hidden", !connection.config);
      }
      var logToggle = document.getElementById("btn-toggle-log");
      if (logToggle) logToggle.textContent = t("settingsLogCount", { n: _logBuffer.length });
    }

    render(connection, notifier, actions) {
      if (notifier) this._notifier = notifier;
      if (actions) this._actions = actions;
      if (this._rendered) {
        this.updateConnection(connection);
        this.updateNotifications(this._notifier);
        return;
      }
      var self = this;
      var html = "";

      // Connection status & recovery actions
      html += '<div class="settings-section">';
      html += '<div class="settings-section-title">' + t("settingsConnection") + "</div>";
      var st = connection.state;
      var stCfg = CONNECTION_STATES[st] || CONNECTION_STATES.disconnected;
      html += '<div class="conn-status">';
      html += '<span class="conn-status-dot' + (stCfg.dot ? " " + stCfg.dot : "") + '"></span>';
      html += '<span class="conn-status-text">' + t(stCfg.textKey) + "</span>";
      html +=
        '<span class="conn-status-addr' +
        (connection.config ? "" : " hidden") +
        '">' +
        (connection.config ? esc(connection.config.host) + ":" + connection.config.port : "") +
        "</span>";
      html += "</div>";
      html += '<div class="btn-group">';
      html +=
        '<button type="button" class="primary-btn" id="btn-settings-reconnect">' +
        t("settingsReconnect") +
        "</button>";
      html +=
        '<button type="button" class="secondary-btn" id="btn-settings-repair">' +
        t("settingsRepair") +
        "</button>";
      html += "</div>";
      html += "</div>";

      // Notifications
      var notifState =
        this._notifier && typeof this._notifier.getState === "function"
          ? this._notifier.getState()
          : "Notification" in window
            ? Notification.permission
            : "unsupported";
      html += '<div class="settings-section">';
      html += '<div class="settings-section-title">' + t("settingsNotifications") + "</div>";
      html += '<div class="settings-notif-row">';
      html +=
        '<span class="settings-notif-status" id="settings-notif-status" role="status" aria-live="polite">' +
        esc(this._notificationStatusLabel(notifState)) +
        "</span>";
      html +=
        '<button type="button" class="primary-btn settings-notif-action' +
        (notifState === "default" ? "" : " hidden") +
        '" id="btn-settings-enable-alerts">' +
        t("alertsEnableBtn") +
        "</button>";
      html += "</div>";
      html += "</div>";

      // Accessibility: Reduce motion toggle
      var reducedMotion = readReducedMotionPref();
      html += '<div class="settings-section">';
      html += '<div class="settings-section-title">' + t("settingsAccessibility") + "</div>";
      html += '<label class="settings-toggle-row" for="toggle-reduced-motion">';
      html += '<span class="settings-toggle-copy">';
      html += '<span class="settings-toggle-label">' + t("settingsReduceMotion") + "</span>";
      html += '<span class="settings-toggle-desc">' + t("settingsReduceMotionDesc") + "</span>";
      html += "</span>";
      html +=
        '<input type="checkbox" class="settings-toggle-input" id="toggle-reduced-motion"' +
        (reducedMotion ? " checked" : "") +
        ">";
      html += "</label>";
      html += "</div>";

      // Log section (collapsed by default)
      html += '<div class="log-section">';
      html +=
        '<button type="button" class="log-toggle" id="btn-toggle-log" aria-expanded="false" aria-controls="settings-log-content">' +
        t("settingsLogCount", { n: _logBuffer.length }) +
        "</button>";
      html += '<div class="log-body" id="settings-log-content"></div>';
      html += "</div>";

      this.container.innerHTML = html;
      this._rendered = true;

      // Render buffered log lines
      var logEl = document.getElementById("settings-log-content");
      if (logEl) {
        for (var li = 0; li < _logBuffer.length; li++) {
          var div = document.createElement("div");
          div.textContent = _logBuffer[li];
          logEl.appendChild(div);
        }
      }

      // Bind connection recovery buttons
      var reconnectBtn = document.getElementById("btn-settings-reconnect");
      if (reconnectBtn) {
        reconnectBtn.addEventListener("click", function () {
          if (self._actions && typeof self._actions.onReconnect === "function") {
            self._actions.onReconnect();
          } else if (connection && typeof connection.reconnectNow === "function") {
            connection.reconnectNow();
          }
        });
      }
      var repairBtn = document.getElementById("btn-settings-repair");
      if (repairBtn) {
        repairBtn.addEventListener("click", function () {
          if (self._actions && typeof self._actions.onRepair === "function") {
            self._actions.onRepair();
          } else if (connection && typeof connection.showManualPairing === "function") {
            connection.showManualPairing();
          }
        });
      }

      // Bind notifications opt-in button
      var enableAlertsBtn = document.getElementById("btn-settings-enable-alerts");
      if (enableAlertsBtn) {
        enableAlertsBtn.addEventListener("click", function () {
          if (self._actions && typeof self._actions.onEnableAlerts === "function") {
            self._actions.onEnableAlerts();
          } else if (self._notifier && typeof self._notifier.requestPermission === "function") {
            Promise.resolve(self._notifier.requestPermission()).then(function () {
              self.updateNotifications(self._notifier);
            });
          }
        });
      }

      // Bind reduce motion toggle
      var motionToggle = document.getElementById("toggle-reduced-motion");
      if (motionToggle) {
        motionToggle.addEventListener("change", function () {
          applyReducedMotionPref(this.checked);
        });
      }

      // Bind log toggle
      var logToggle = document.getElementById("btn-toggle-log");
      var logBody = document.getElementById("settings-log-content");
      if (logToggle && logBody) {
        logToggle.addEventListener("click", function () {
          var isOpen = logToggle.classList.toggle("open");
          logBody.classList.toggle("open", isOpen);
          if (logToggle.setAttribute) logToggle.setAttribute("aria-expanded", String(isOpen));
          if (isOpen) logBody.scrollTop = logBody.scrollHeight;
        });
      }
    }
  }

  // === App ===

  class App {
    constructor() {
      this.connection = new ConnectionManager();
      this.notifier = new NotificationManager();
      this.relativeTimeTicker = new RelativeTimeTicker();
      var selfApp = this;
      this.renderer = new SessionRenderer(
        document.getElementById("session-list"),
        this.relativeTimeTicker,
        {
          onReconnect: function () {
            selfApp.connection.reconnectNow();
          },
          onOpenSettings: function () {
            selfApp._switchTab("settings");
          },
        }
      );
      this.permissionBanner = new PermissionBanner(
        document.getElementById("permission-banner-container"),
        this.notifier,
        this.relativeTimeTicker
      );
      this.settingsRenderer = new SettingsRenderer(document.getElementById("settings-content"));
      this.activeTab = "sessions";
      applyReducedMotionPref(readReducedMotionPref());

      window._clawdApp = this;

      this._bindNav();
      this._bindRepairModal();
      this._bindConnection();
      this.renderer.startStaleCleanup();

      if (navigator.serviceWorker)
        navigator.serviceWorker.register("/mobile/sw.js").catch(function () {});
      this._autoConnect();
    }

    _clearPairingInputError(input, statusEl) {
      if (input && typeof input.removeAttribute === "function") {
        input.removeAttribute("aria-invalid");
      }
      if (statusEl && statusEl.classList) {
        statusEl.classList.remove("error");
        statusEl.classList.remove("is-error");
      }
    }

    _validatePairingInput(input, statusEl, statusId) {
      var code = input && typeof input.value === "string" ? input.value.trim() : "";
      if (!code) {
        if (input && typeof input.setAttribute === "function") {
          input.setAttribute("aria-invalid", "true");
          if (statusId) input.setAttribute("aria-describedby", statusId);
        }
        if (statusEl) {
          statusEl.textContent = t("pairEmpty");
          if (statusEl.classList) {
            statusEl.classList.add("error");
            statusEl.classList.add("is-error");
          }
        }
        if (input && typeof input.focus === "function") input.focus();
        return "";
      }
      this._clearPairingInputError(input, statusEl);
      return code;
    }

    _autoConnect() {
      var self = this;
      var form = document.getElementById("pair-form");
      var input = document.getElementById("pair-code");
      var hintEl = document.getElementById("pair-hint");
      if (input) {
        input.addEventListener("input", function () {
          self._clearPairingInputError(input, hintEl);
        });
      }
      if (form)
        form.addEventListener("submit", function (event) {
          event.preventDefault();
          var code = self._validatePairingInput(input, hintEl, "pair-hint");
          if (code) self.connection.rePair(code);
        });
      this.connection.start();
    }

    _bindNav() {
      var self = this;
      var tabs = Array.prototype.slice.call(document.querySelectorAll(".nav-tab"));
      tabs.forEach(function (tab, index) {
        tab.addEventListener("click", function () {
          self._switchTab(this.getAttribute("data-tab"));
        });
        tab.addEventListener("keydown", function (event) {
          var nextIndex = -1;
          if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
          else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
          else if (event.key === "Home") nextIndex = 0;
          else if (event.key === "End") nextIndex = tabs.length - 1;
          if (nextIndex === -1) return;
          if (event.preventDefault) event.preventDefault();
          var target = tabs[nextIndex];
          self._switchTab(target.getAttribute("data-tab"));
          if (typeof target.focus === "function") target.focus();
        });
      });
    }

    _switchTab(tabId) {
      this.activeTab = tabId;
      document.querySelectorAll(".nav-tab").forEach(function (tab) {
        var isActive = tab.getAttribute("data-tab") === tabId;
        tab.classList.toggle("active", isActive);
        if (tab.setAttribute) {
          tab.setAttribute("aria-selected", String(isActive));
          tab.setAttribute("tabindex", isActive ? "0" : "-1");
        }
      });
      var sessionsPage = document.getElementById("page-sessions");
      var settingsPage = document.getElementById("page-settings");
      if (sessionsPage) sessionsPage.classList.toggle("hidden", tabId !== "sessions");
      if (settingsPage) settingsPage.classList.toggle("hidden", tabId !== "settings");
      if (tabId === "settings") {
        this._renderSettings();
      }
    }

    _renderSettings() {
      var self = this;
      if (this.settingsRenderer) {
        this.settingsRenderer.render(this.connection, this.notifier, {
          onReconnect: function () {
            self.connection.reconnectNow();
          },
          onRepair: function () {
            if (
              self.connection &&
              typeof self.connection.hasActiveOrSavedSession === "function" &&
              self.connection.hasActiveOrSavedSession()
            ) {
              self._openRepairModal();
            } else {
              self.connection.showManualPairing();
            }
          },
          onEnableAlerts: function () {
            self._handleEnableAlerts();
          },
        });
      }
    }

    _bindRepairModal() {
      var self = this;
      var backdrop = document.getElementById("repair-modal-backdrop");
      var dialog = document.getElementById("repair-modal");
      if (!backdrop || this._repairModalBound) return;
      this._repairModalBound = true;

      var titleEl = document.getElementById("repair-modal-title");
      var noteEl = document.getElementById("repair-modal-note");
      var closeBtn = document.getElementById("repair-modal-close");
      var cancelBtn = document.getElementById("repair-cancel-btn");
      var form = document.getElementById("repair-modal-form");
      var input = document.getElementById("repair-code-input");
      var statusEl = document.getElementById("repair-modal-status");

      if (titleEl) titleEl.textContent = t("repairModalTitle");
      if (noteEl) noteEl.textContent = t("repairModalNote");
      if (cancelBtn) cancelBtn.textContent = t("repairModalCancel");
      if (closeBtn && closeBtn.setAttribute) {
        closeBtn.setAttribute("aria-label", t("repairModalClose"));
      }

      if (
        window.ClawdOverlayFocus &&
        typeof window.ClawdOverlayFocus.createModalFocusController === "function"
      ) {
        this._repairModalFocusController = window.ClawdOverlayFocus.createModalFocusController({
          dialog: dialog || backdrop,
          backgroundSelectors: ["#top-bar", "#main-content", ".bottom-nav-shell"],
          doc: document,
          fallbackFocus: "#btn-settings-repair",
          onEscape: function () {
            self._closeRepairModal({ restoreFocus: true });
          },
        });
      } else {
        document.addEventListener("keydown", function (event) {
          if (!event || event.key !== "Escape") return;
          if (!self._isRepairModalOpen()) return;
          if (typeof event.preventDefault === "function") event.preventDefault();
          self._closeRepairModal({ restoreFocus: true });
        });
      }

      if (cancelBtn) {
        cancelBtn.addEventListener("click", function () {
          self._closeRepairModal({ restoreFocus: true });
        });
      }
      if (closeBtn) {
        closeBtn.addEventListener("click", function () {
          self._closeRepairModal({ restoreFocus: true });
        });
      }
      backdrop.addEventListener("click", function (event) {
        if (event && event.target === backdrop) {
          self._closeRepairModal({ restoreFocus: true });
        }
      });
      if (input) {
        input.addEventListener("input", function () {
          self._clearPairingInputError(input, statusEl);
        });
      }
      if (form) {
        form.addEventListener("submit", function (event) {
          if (event && typeof event.preventDefault === "function") event.preventDefault();
          var codeInput = document.getElementById("repair-code-input");
          var modalStatus = document.getElementById("repair-modal-status");
          var code = self._validatePairingInput(codeInput, modalStatus, "repair-modal-status");
          if (!code) {
            announceStatus(t("pairEmpty"), "assertive");
            return;
          }
          self._setRepairModalBusy(true);
          self._setRepairModalStatus(t("connConnecting"), false);
          self.connection.startTransactionalRePair(code, {
            onError: function (message) {
              self._setRepairModalBusy(false);
              if (codeInput && typeof codeInput.setAttribute === "function") {
                codeInput.setAttribute("aria-invalid", "true");
                codeInput.setAttribute("aria-describedby", "repair-modal-status");
              }
              self._setRepairModalStatus(message, true);
              if (codeInput && typeof codeInput.focus === "function") codeInput.focus();
            },
            onSuccess: function () {
              self._setRepairModalBusy(false);
              self._closeRepairModal({ restoreFocus: true });
            },
          });
        });
      }
    }

    _isRepairModalOpen() {
      var backdrop = document.getElementById("repair-modal-backdrop");
      return !!(backdrop && backdrop.classList && !backdrop.classList.contains("hidden"));
    }

    _setRepairModalStatus(message, isError) {
      var statusEl = document.getElementById("repair-modal-status");
      if (!statusEl) return;
      statusEl.textContent = message || "";
      if (statusEl.classList) {
        statusEl.classList.toggle("is-error", !!isError);
        statusEl.classList.toggle("error", !!isError);
      }
      if (message && isError) announceStatus(message, "assertive");
    }

    _setRepairModalBusy(busy) {
      var form = document.getElementById("repair-modal-form");
      var submitBtn = document.getElementById("repair-submit-btn");
      var input = document.getElementById("repair-code-input");
      var targets = [form, submitBtn];
      for (var i = 0; i < targets.length; i++) {
        var el = targets[i];
        if (!el) continue;
        if (busy) {
          if (typeof el.setAttribute === "function") el.setAttribute("aria-busy", "true");
        } else if (typeof el.removeAttribute === "function") {
          el.removeAttribute("aria-busy");
        }
      }
      if (submitBtn) submitBtn.disabled = !!busy;
      if (input) input.disabled = !!busy;
    }

    _openRepairModal() {
      var triggerEl = document.activeElement || null;
      this._bindRepairModal();
      var backdrop = document.getElementById("repair-modal-backdrop");
      if (!backdrop) return;
      var input = document.getElementById("repair-code-input");
      var statusEl = document.getElementById("repair-modal-status");
      if (input) {
        input.value = "";
        this._clearPairingInputError(input, statusEl);
        if (typeof input.setAttribute === "function") {
          input.setAttribute("aria-describedby", "repair-modal-status");
        }
      }
      this._setRepairModalBusy(false);
      this._setRepairModalStatus(t("pairPrompt"), false);
      if (backdrop.classList) backdrop.classList.remove("hidden");
      if (
        this._repairModalFocusController &&
        typeof this._repairModalFocusController.activate === "function"
      ) {
        this._repairModalFocusController.activate({
          restoreTarget: triggerEl,
          doc: document,
        });
      }
      if (input && typeof input.focus === "function") input.focus();
    }

    _closeRepairModal(options) {
      var opts = options || {};
      var backdrop = document.getElementById("repair-modal-backdrop");
      var input = document.getElementById("repair-code-input");
      var statusEl = document.getElementById("repair-modal-status");
      if (this.connection && typeof this.connection.cancelTransactionalRePair === "function") {
        this.connection.cancelTransactionalRePair();
      }
      this._setRepairModalBusy(false);
      this._clearPairingInputError(input, statusEl);
      if (!backdrop || !backdrop.classList || backdrop.classList.contains("hidden")) return;
      var shouldRestore = opts.restoreFocus !== false;
      if (
        this._repairModalFocusController &&
        typeof this._repairModalFocusController.deactivate === "function"
      ) {
        backdrop.classList.add("hidden");
        this._repairModalFocusController.deactivate({ restoreFocus: shouldRestore });
      } else {
        if (shouldRestore) {
          var focusHelper = window.ClawdOverlayFocus;
          var fallbacks = ["#btn-settings-repair", "#tab-settings"];
          var restored = null;
          if (focusHelper && typeof focusHelper.restoreFocusBeforeHide === "function") {
            restored = focusHelper.restoreFocusBeforeHide(backdrop, fallbacks, document);
          }
          if (!restored && focusHelper && typeof focusHelper.focusFirstTarget === "function") {
            restored = focusHelper.focusFirstTarget(fallbacks, document);
          }
          if (!restored) {
            var trigger = document.getElementById("btn-settings-repair");
            if (trigger && typeof trigger.focus === "function") trigger.focus();
          }
        }
        backdrop.classList.add("hidden");
      }
    }

    _handleEnableAlerts() {
      var self = this;
      Promise.resolve(this.notifier.requestPermission()).then(function () {
        self._renderAlertsBanner();
        if (
          self.settingsRenderer &&
          typeof self.settingsRenderer.updateNotifications === "function"
        ) {
          self.settingsRenderer.updateNotifications(self.notifier);
        }
      });
    }

    _renderAlertsBanner() {
      var container = document.getElementById("alerts-banner-container");
      if (!container) return;
      var notifState =
        this.notifier && typeof this.notifier.getState === "function"
          ? this.notifier.getState()
          : "unsupported";
      var shouldShow =
        this.connection.state === "connected" && notifState === "default" && !readAlertsDismissed();
      if (!shouldShow) {
        var focusHelper = window.ClawdOverlayFocus;
        var fallbacks = ["#permission-banner-container", "#session-list", "#tab-sessions"];
        if (focusHelper && typeof focusHelper.restoreFocusBeforeHide === "function") {
          focusHelper.restoreFocusBeforeHide(container, fallbacks, document);
        } else if (
          document.activeElement &&
          typeof container.contains === "function" &&
          container.contains(document.activeElement)
        ) {
          for (var fi = 0; fi < fallbacks.length; fi++) {
            var candidate = document.querySelector(fallbacks[fi]);
            if (!candidate || (candidate.classList && candidate.classList.contains("hidden"))) {
              continue;
            }
            var focusTarget =
              typeof candidate.querySelector === "function"
                ? candidate.querySelector("button:not([disabled]), [tabindex]:not([tabindex='-1'])")
                : null;
            var target = focusTarget || candidate;
            if (target && typeof target.focus === "function") {
              try {
                target.focus({ preventScroll: true });
              } catch {
                target.focus();
              }
              break;
            }
          }
        }
        container.classList.add("hidden");
        container.innerHTML = "";
        return;
      }
      var self = this;
      container.classList.remove("hidden");
      container.innerHTML =
        '<div class="alerts-banner" role="region" aria-label="' +
        esc(t("settingsNotifications")) +
        '">' +
        '<div class="alerts-banner-copy">' +
        '<div class="alerts-banner-title">' +
        esc(t("alertsBannerTitle")) +
        "</div>" +
        '<div class="alerts-banner-body">' +
        esc(t("alertsBannerBody")) +
        "</div>" +
        "</div>" +
        '<div class="alerts-banner-actions">' +
        '<button type="button" class="primary-btn" id="btn-enable-alerts">' +
        esc(t("alertsEnableBtn")) +
        "</button>" +
        '<button type="button" class="secondary-btn" id="btn-dismiss-alerts">' +
        esc(t("alertsNotNowBtn")) +
        "</button>" +
        "</div>" +
        "</div>";
      var enableBtn = document.getElementById("btn-enable-alerts");
      if (enableBtn) {
        enableBtn.addEventListener("click", function () {
          self._handleEnableAlerts();
        });
      }
      var dismissBtn = document.getElementById("btn-dismiss-alerts");
      if (dismissBtn) {
        dismissBtn.addEventListener("click", function () {
          markAlertsDismissed();
          self._renderAlertsBanner();
        });
      }
    }

    _bindConnection() {
      var self = this;
      this.connection.onStateChange = function (state) {
        self._updateConnectionStatus(state);
        if (state === "connected") {
          if (self.renderer && typeof self.renderer.setDisconnected === "function")
            self.renderer.setDisconnected(false);
        } else {
          self.permissionBanner.setDisconnected(true);
          if (self.renderer && typeof self.renderer.setDisconnected === "function")
            self.renderer.setDisconnected(true);
          if (
            (state === "auth_failed" || state === "disconnected" || state === "reconnecting") &&
            self.renderer &&
            typeof self.renderer.setLoading === "function"
          ) {
            self.renderer.setLoading(false);
          }
        }
        self._renderAlertsBanner();
        if (self.activeTab === "settings" && self.settingsRenderer) {
          if (typeof self.settingsRenderer.updateConnection === "function")
            self.settingsRenderer.updateConnection(self.connection);
          else self._renderSettings();
        }
      };
      this.connection.onDisconnected = function () {
        self.permissionBanner.setDisconnected(true);
        if (self.renderer && typeof self.renderer.setDisconnected === "function")
          self.renderer.setDisconnected(true);
      };
      this.connection.onAccessReset = function () {
        if (typeof self._closeRepairModal === "function") {
          self._closeRepairModal({ restoreFocus: false });
        }
        self.permissionBanner.clearForAccessReset();
        if (self.renderer && typeof self.renderer.setDisconnected === "function")
          self.renderer.setDisconnected(true);
      };
      this.connection.onShowPairing = function () {
        if (typeof self._closeRepairModal === "function") {
          self._closeRepairModal({ restoreFocus: false });
        }
        if (self.renderer && typeof self.renderer.setPairing === "function")
          self.renderer.setPairing(true);
        if (self.renderer && typeof self.renderer.setLoading === "function")
          self.renderer.setLoading(false);
        if (self.activeTab !== "sessions" && typeof self._switchTab === "function")
          self._switchTab("sessions");
      };
      this.connection.onHidePairing = function () {
        if (self.renderer && typeof self.renderer.setPairing === "function")
          self.renderer.setPairing(false);
      };
      this.connection.onMessage = function (msg) {
        if (msg.type === "snapshot") {
          self.renderer.updateFromSnapshot(msg.sessions || {});
          var features = msg.features;
          if (features && Object.hasOwn(features, "permissionPreview")) {
            self.permissionBanner.setFeature(features.permissionPreview);
          } else {
            self.permissionBanner.replace({ supported: false, enabled: false }, [], msg.timestamp);
          }
          log("Snapshot: " + Object.keys(msg.sessions || {}).length + " sessions");
        } else if (msg.type === "state") {
          self.renderer.updateState(msg.sessionId, msg.data);
          self.notifier.onStateChange(msg.sessionId, msg.data);
        } else if (msg.type === "session_deleted") {
          self.renderer.removeSession(msg.sessionId);
        } else if (msg.type === "tool_output") {
          var sid = msg.sessionId;
          var session = self.renderer.sessions.get(sid);
          if (session) {
            session.lastOutput = {
              toolName: msg.data.toolName,
              output: (msg.data.output || "").substring(0, 200),
              at: msg.timestamp || Date.now(),
            };
          }
        } else if (msg.type === "permission_snapshot") {
          self.permissionBanner.replace(msg.feature, msg.permissions, msg.timestamp);
          log(
            "Permission snapshot: " + (Array.isArray(msg.permissions) ? msg.permissions.length : 0)
          );
        } else if (msg.type === "permission_request") {
          if (self.permissionBanner.upsert(msg.permission, msg.timestamp))
            log("Permission request received");
        } else if (msg.type === "permission_dismissed") {
          if (
            self.permissionBanner.retract(msg.requestId, {
              reason: msg.reason,
              decided: msg.decided,
            })
          ) {
            log("Permission request dismissed: " + (msg.reason || "unknown"));
          }
        }
      };
    }

    _updateConnectionStatus(state) {
      var config = CONNECTION_STATES[state] || CONNECTION_STATES.disconnected;
      var dot = document.getElementById("connection-dot");
      var text = document.getElementById("connection-text");
      var label = config.textKey ? t(config.textKey) : "";
      dot.className = "connection-dot" + (config.dot ? " " + config.dot : "");
      text.textContent = label;
      text.className = "connection-text" + (state === "connected" ? " connected" : "");
      if (label) {
        announceStatus(label, state === "auth_failed" ? "assertive" : "polite");
      }
    }
  }

  if (window.__CLAWD_MOBILE_TEST__) {
    window.__CLAWD_MOBILE_TEST__.exports = {
      App: App,
      ConnectionManager: ConnectionManager,
      NotificationManager: NotificationManager,
      PermissionBanner: PermissionBanner,
      RelativeTimeTicker: RelativeTimeTicker,
      SessionRenderer: SessionRenderer,
      SettingsRenderer: SettingsRenderer,
      formatWaitingAge: formatWaitingAge,
      showToast: showToast,
    };
  }

  // === Init ===
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", function () {
      new App();
    });
  else new App();
})();
