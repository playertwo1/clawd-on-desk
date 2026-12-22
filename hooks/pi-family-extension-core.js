"use strict";

// Shared core helpers for Pi-family extensions (Pi and OMP / oh-my-pi).
//
// Staged verbatim alongside each agent core inside the installed extension
// directory, so this module must stay dependency-free.

// Kept in step with hooks/shared-process.js NESTED_TERMINAL_ENV; duplicated
// rather than imported because this module ships standalone in the extension.
const NESTED_TERMINAL_ENV = [
  "WT_SESSION",
  "ALACRITTY_WINDOW_ID",
  "WEZTERM_PANE",
  "KITTY_WINDOW_ID",
  "KONSOLE_VERSION",
  "GNOME_TERMINAL_SCREEN",
  "ConEmuPID",
  "TMUX",
  "STY",
  "ZELLIJ",
];

const T3_CODE_PROCESS_NAME = "t3code";

// Entries list the current process and its ancestors in walk order.
// In T3 Code, the inner t3code process is a windowless server.
// The outermost t3code process owns the window.
function pickSourcePid(entries, platform) {
  const firstIndex = entries.findIndex((entry) => entry.isTerminal || entry.isEditor);
  if (firstIndex === -1) return 0;

  const first = entries[firstIndex];
  if (first.isEditor || platform !== "linux" || first.name !== T3_CODE_PROCESS_NAME) {
    return first.pid;
  }

  let sourcePid = first.pid;
  for (let i = firstIndex + 1; i < entries.length; i++) {
    const parent = entries[i];
    if (!parent.isTerminal || parent.name !== T3_CODE_PROCESS_NAME) break;
    sourcePid = parent.pid;
  }
  return sourcePid;
}

function parseMode(argv = process.argv) {
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-p" || arg === "--print") return "print";
    if (arg === "--mode") {
      const value = args[i + 1];
      if (value === "print" || value === "json" || value === "rpc") return value;
    }
    if (typeof arg === "string" && arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (value === "print" || value === "json" || value === "rpc") return value;
    }
  }
  return "interactive";
}

function isInteractiveMode(runtime = {}) {
  const mode = parseMode(runtime.argv || process.argv);
  if (mode !== "interactive") return false;
  const stdin = runtime.stdin || process.stdin;
  const stdout = runtime.stdout || process.stdout;
  return !!(stdin && stdin.isTTY && stdout && stdout.isTTY);
}

// Headless workers share the process with interactive sessions; only a session
// that owns a UI is a conversation a user can be sent back to.
function shouldReport(ctx, runtime = {}) {
  if (ctx && typeof ctx.hasUI === "boolean") return ctx.hasUI;
  return isInteractiveMode(runtime);
}

function safeString(value, fallback = "") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed || fallback;
}

function safePositiveInteger(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function safeCall(fn) {
  if (typeof fn !== "function") return null;
  try {
    return fn();
  } catch {
    return null;
  }
}

function readSessionId(ctx) {
  const manager = ctx && ctx.sessionManager;
  const candidates = [
    safeCall(manager && manager.getSessionId && manager.getSessionId.bind(manager)),
    safeCall(manager && manager.getSessionFile && manager.getSessionFile.bind(manager)),
  ];
  for (const candidate of candidates) {
    const value = safeString(candidate, "");
    if (value) return value;
  }
  return "default";
}

function addToolFields(payload, nativeEvent) {
  if (!nativeEvent || typeof nativeEvent !== "object") return;
  const toolName = safeString(nativeEvent.toolName, "");
  const toolCallId = safeString(nativeEvent.toolCallId, "");
  if (toolName) payload.tool_name = toolName;
  if (toolCallId) payload.tool_use_id = toolCallId;
}

function buildBasePayload({ agentId, hookSource, sessionTitle }, options = {}) {
  const ctx = options.ctx || {};
  const metadata = options.metadata || {};
  const payload = {
    agent_id: agentId,
    hook_source: hookSource,
    event: safeString(options.event, "SessionStart"),
    state: safeString(options.state, "idle"),
    session_id: `${agentId}:${readSessionId(ctx)}`,
  };

  if (typeof sessionTitle === "string") {
    payload.session_title = sessionTitle;
  }

  const agentPid = safePositiveInteger(options.agentPid);
  if (agentPid) payload.agent_pid = agentPid;

  const cwd = safeString(metadata.cwd, "") || safeString(ctx.cwd, "");
  if (cwd) payload.cwd = cwd;

  const sourcePid = safePositiveInteger(metadata.sourcePid);
  if (sourcePid) payload.source_pid = sourcePid;

  const pidChain = Array.isArray(metadata.pidChain)
    ? metadata.pidChain.map(safePositiveInteger).filter(Boolean).slice(0, 12)
    : [];
  if (pidChain.length > 0) payload.pid_chain = pidChain;

  const tmuxSocket =
    typeof metadata.tmuxSocket === "string" && /^[\w.-]{1,64}$/.test(metadata.tmuxSocket)
      ? metadata.tmuxSocket
      : typeof metadata.tmuxSocket === "string" &&
          metadata.tmuxSocket.startsWith("/") &&
          metadata.tmuxSocket.length <= 4096 &&
          !/[\0\r\n]/.test(metadata.tmuxSocket)
        ? metadata.tmuxSocket
        : null;
  if (tmuxSocket) payload.tmux_socket = tmuxSocket;

  const tmuxClient =
    typeof metadata.tmuxClient === "string" &&
    metadata.tmuxClient.length <= 256 &&
    !metadata.tmuxClient.startsWith("-") &&
    /^[\w./:-]+$/.test(metadata.tmuxClient)
      ? metadata.tmuxClient
      : null;
  if (tmuxClient) payload.tmux_client = tmuxClient;

  // Unlike the fields above, this one is not resolver metadata — the extension
  // runs in-process with the Pi-family CLI, so Orca's pane key is simply in the
  // env. Validated locally rather than imported because this module ships
  // standalone inside the extension. `options.env` keeps payload assertions
  // hermetic. A terminal that advertises itself in the environment means a real
  // terminal inherited the pane key from the Orca pane it was launched from and
  // lives in its own window — see orcaPaneKeyFromEnv in shared-process.js for
  // the list and the residual gap.
  const env = options.env || process.env;
  const inOrcaPane =
    !!env && env.TERM_PROGRAM === "Orca" && !NESTED_TERMINAL_ENV.some((key) => env[key]);
  const rawPaneKey =
    inOrcaPane && typeof env.ORCA_PANE_KEY === "string" ? env.ORCA_PANE_KEY.trim() : null;
  const orcaPaneKey =
    rawPaneKey && rawPaneKey.length <= 256 && /^[\w-]+:[\w-]+$/.test(rawPaneKey)
      ? rawPaneKey
      : null;
  if (orcaPaneKey) payload.orca_pane_key = orcaPaneKey;

  if (metadata.editor === "code" || metadata.editor === "cursor") {
    payload.editor = metadata.editor;
  }

  addToolFields(payload, options.nativeEvent);
  return payload;
}

function chainDelivery(chains, key, task) {
  const previous = chains.get(key) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(task)
    .catch(() => {});
  chains.set(key, next);
  const cleanup = () => {
    if (chains.get(key) === next) chains.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

const api = {
  NESTED_TERMINAL_ENV,
  T3_CODE_PROCESS_NAME,
  addToolFields,
  buildBasePayload,
  chainDelivery,
  isInteractiveMode,
  parseMode,
  pickSourcePid,
  readSessionId,
  safeCall,
  safePositiveInteger,
  safeString,
  shouldReport,
};

module.exports = api;
module.exports.default = api;
