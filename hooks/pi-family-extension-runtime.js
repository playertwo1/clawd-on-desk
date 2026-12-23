"use strict";

// Shared runtime for Pi-family extensions (Pi and OMP / oh-my-pi).
//
// Staged verbatim alongside index.ts inside each installed extension directory,
// so this module must stay dependency-free (Node built-ins only).

const childProcess = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const CLAWD_SERVER_ID = "clawd-on-desk";
const CLAWD_SERVER_HEADER = "x-clawd-server";
const STATE_PATH = "/state";
const DEFAULT_SERVER_PORT = 23333;
const SERVER_PORTS = [23333, 23334, 23335, 23336, 23337];
const RUNTIME_CONFIG_PATH = path.join(os.homedir(), ".clawd", "runtime.json");
const HTTP_TIMEOUT_MS = 150;
const ANCESTRY_RETRY_COOLDOWN_MS = 30000;
const TMUX_CLIENT_REFRESH_INTERVAL_MS = 5000;
const WINDOWS_SNAPSHOT_TIMEOUT_MS = 3000;
const UNIX_SNAPSHOT_TIMEOUT_MS = 1000;
const SNAPSHOT_MAX_BUFFER = 8 * 1024 * 1024;
const TMUX_CLIENT_TIMEOUT_MS = 500;

const TERMINAL_NAMES_WIN = [
  "windowsterminal.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "code.exe",
  "alacritty.exe",
  "wezterm-gui.exe",
  "mintty.exe",
  "conemu64.exe",
  "conemu.exe",
  "hyper.exe",
  "tabby.exe",
  "antigravity.exe",
  "warp.exe",
  "iterm.exe",
  "ghostty.exe",
];
const TERMINAL_NAMES_MAC = [
  "terminal",
  "iterm2",
  "alacritty",
  "wezterm-gui",
  "kitty",
  "hyper",
  "tabby",
  "warp",
  "ghostty",
];
const TERMINAL_NAMES_LINUX = [
  "gnome-terminal",
  "kgx",
  "konsole",
  "xfce4-terminal",
  "tilix",
  "alacritty",
  "wezterm",
  "wezterm-gui",
  "kitty",
  "ghostty",
  "xterm",
  "lxterminal",
  "terminator",
  "tabby",
  "hyper",
  "warp",
  "t3code",
];

const SYSTEM_BOUNDARY_WIN = new Set([
  "explorer.exe",
  "services.exe",
  "winlogon.exe",
  "svchost.exe",
]);
const SYSTEM_BOUNDARY_MAC = new Set(["launchd", "init", "systemd"]);
const SYSTEM_BOUNDARY_LINUX = new Set(["systemd", "init"]);

const EDITOR_BY_PROCESS_WIN = new Map([
  ["code.exe", "code"],
  ["cursor.exe", "cursor"],
]);
const EDITOR_BY_PROCESS_MAC = new Map([
  ["code", "code"],
  ["cursor", "cursor"],
]);
const EDITOR_BY_PROCESS_LINUX = new Map([
  ["code", "code"],
  ["code-insiders", "code"],
  ["cursor", "cursor"],
]);

const EDITOR_PATH_CHECKS = [
  ["visual studio code", "code"],
  ["cursor.app", "cursor"],
];

function getPlatformProcessConfig() {
  if (process.platform === "win32") {
    return {
      terminalNames: new Set(TERMINAL_NAMES_WIN),
      systemBoundary: SYSTEM_BOUNDARY_WIN,
      editorByProcess: EDITOR_BY_PROCESS_WIN,
    };
  }
  if (process.platform === "linux") {
    return {
      terminalNames: new Set(TERMINAL_NAMES_LINUX),
      systemBoundary: SYSTEM_BOUNDARY_LINUX,
      editorByProcess: EDITOR_BY_PROCESS_LINUX,
    };
  }
  return {
    terminalNames: new Set(TERMINAL_NAMES_MAC),
    systemBoundary: SYSTEM_BOUNDARY_MAC,
    editorByProcess: EDITOR_BY_PROCESS_MAC,
  };
}

// Immutable process ancestry is cached for the lifetime of the host process once
// a non-empty pidChain is resolved (no TTL expiry, matching hooks/pid-cache.js).
let ancestryCache = null;
let ancestryRefreshInFlight = false;
let ancestryRetryAfterMs = 0;

let tmuxClientCache = { pane: null, value: undefined, refreshedAt: 0 };
let tmuxClientRefreshInFlight = false;

function normalizePort(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9][0-9]{0,4}$/.test(value)))
    return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function readRuntimePort() {
  try {
    const raw = JSON.parse(fs.readFileSync(RUNTIME_CONFIG_PATH, "utf8"));
    return raw?.app === CLAWD_SERVER_ID ? normalizePort(raw.port) : null;
  } catch {
    return null;
  }
}

function getPortCandidates() {
  const ports = [];
  const seen = new Set();
  const add = (port) => {
    if (!port || seen.has(port)) return;
    seen.add(port);
    ports.push(port);
  };
  add(readRuntimePort());
  add(DEFAULT_SERVER_PORT);
  for (const port of SERVER_PORTS) add(port);
  return ports;
}

function readHeader(res, headerName) {
  const value = res.headers[headerName];
  return Array.isArray(value) ? value[0] : value;
}

function isClawdResponse(res, body) {
  if (readHeader(res, CLAWD_SERVER_HEADER) === CLAWD_SERVER_ID) return true;
  if (!body) return false;
  try {
    const parsed = JSON.parse(body);
    return !!(parsed && parsed.app === CLAWD_SERVER_ID);
  } catch {
    return false;
  }
}

function postStateToPort(port, payload) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: STATE_PATH,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: HTTP_TIMEOUT_MS,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 256) body += chunk;
        });
        res.on("end", () => resolve(isClawdResponse(res, body)));
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end(payload);
  });
}

async function postState(payload) {
  const body = JSON.stringify(payload);
  for (const port of getPortCandidates()) {
    if (await postStateToPort(port, body)) return true;
  }
  return false;
}

function normalizeProcessName(name) {
  return path.basename(String(name || "").trim()).toLowerCase();
}

function detectEditor(name, editorByProcess) {
  const normalized = normalizeProcessName(name);
  const mapped = editorByProcess.get(normalized);
  if (mapped) return mapped;
  const lower = String(name || "").toLowerCase();
  for (const [pattern, editor] of EDITOR_PATH_CHECKS) {
    if (lower.includes(pattern)) return editor;
  }
  return undefined;
}

function parseWindowsProcessSnapshot(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return new Map();
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return new Map();
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const map = new Map();
  for (const proc of list) {
    if (!proc || typeof proc !== "object") continue;
    const pid = Number(proc.ProcessId);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const rawName = typeof proc.Name === "string" ? proc.Name : "";
    const ppid = Number(proc.ParentProcessId) || 0;
    if (!rawName) continue;
    map.set(pid, { rawName, name: normalizeProcessName(rawName), ppid: Math.floor(ppid) });
  }
  return map;
}

function parseUnixProcessSnapshot(raw) {
  const map = new Map();
  for (const line of String(raw || "").split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(ppid)) continue;
    const rawName = match[3].trim();
    if (!rawName) continue;
    map.set(pid, { rawName, name: normalizeProcessName(rawName), ppid: Math.floor(ppid) });
  }
  return map;
}

function getProcessSnapshotCommand() {
  if (process.platform === "win32") {
    return {
      file: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name | ConvertTo-Json -Compress",
      ],
      options: {
        encoding: "utf8",
        timeout: WINDOWS_SNAPSHOT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: SNAPSHOT_MAX_BUFFER,
      },
      parse: parseWindowsProcessSnapshot,
    };
  }
  return {
    file: "ps",
    args: ["-A", "-o", "pid=,ppid=,comm="],
    options: {
      encoding: "utf8",
      timeout: UNIX_SNAPSHOT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: SNAPSHOT_MAX_BUFFER,
    },
    parse: parseUnixProcessSnapshot,
  };
}

function getProcessSnapshotSync() {
  const { file, args, options, parse } = getProcessSnapshotCommand();
  try {
    const raw = childProcess.execFileSync(file, args, options);
    return parse(raw);
  } catch {
    return new Map();
  }
}

function buildAncestryFromSnapshot(snapshot) {
  const pidChain = [];
  const entries = [];
  let editor;
  let pid = process.pid;
  const { terminalNames, systemBoundary, editorByProcess } = getPlatformProcessConfig();

  for (let depth = 0; depth < 12; depth++) {
    const snap = snapshot.get(pid);
    if (!snap || snap.ppid <= 0) break;
    const info = { pid, ppid: snap.ppid, name: snap.name, rawName: snap.rawName };
    pidChain.push(info.pid);

    const editorName = detectEditor(info.rawName || info.name, editorByProcess);
    if (!editor && editorName) editor = editorName;
    entries.push({
      pid: info.pid,
      name: info.name,
      isTerminal: terminalNames.has(info.name),
      isEditor: Boolean(editorName),
    });

    if (systemBoundary.has(info.name)) break;
    if (!info.ppid || info.ppid === pid) break;
    pid = info.ppid;
  }

  return { pidChain, entries, editor };
}

function refreshAncestryAsync() {
  if (ancestryCache || ancestryRefreshInFlight) return;
  if (ancestryRetryAfterMs > 0 && Date.now() < ancestryRetryAfterMs) return;

  ancestryRefreshInFlight = true;
  const { file, args, options, parse } = getProcessSnapshotCommand();
  try {
    childProcess.execFile(file, args, options, (err, stdout) => {
      ancestryRefreshInFlight = false;
      // Ignore stale async results if a valid ancestry cache is already latched.
      if (ancestryCache) return;
      if (!err) {
        const ancestry = buildAncestryFromSnapshot(parse(stdout));
        if (ancestry.pidChain.length > 0) {
          ancestryCache = ancestry;
          ancestryRetryAfterMs = 0;
          return;
        }
      }
      ancestryRetryAfterMs = Date.now() + ANCESTRY_RETRY_COOLDOWN_MS;
    });
  } catch {
    ancestryRefreshInFlight = false;
    if (!ancestryCache) {
      ancestryRetryAfterMs = Date.now() + ANCESTRY_RETRY_COOLDOWN_MS;
    }
  }
}

function readTmuxSocket() {
  if (!process.env.TMUX) return undefined;
  const socketPath = process.env.TMUX.split(",")[0];
  if (
    socketPath &&
    socketPath.startsWith("/") &&
    socketPath.length <= 4096 &&
    !/[\0\r\n]/.test(socketPath)
  ) {
    return socketPath;
  }
  return undefined;
}

function parseTmuxClient(raw) {
  const target = String(raw || "")
    .split("\n")
    .map((s) => s.trim())
    .find(Boolean);
  if (target && target.length <= 256 && !target.startsWith("-") && /^[\w./:-]+$/.test(target)) {
    return target;
  }
  return undefined;
}

function refreshTmuxClientAsync(pane) {
  if (!pane || tmuxClientRefreshInFlight) return;
  tmuxClientRefreshInFlight = true;
  try {
    childProcess.execFile(
      "tmux",
      ["list-clients", "-t", pane, "-F", "#{client_tty}"],
      { encoding: "utf8", timeout: TMUX_CLIENT_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        tmuxClientRefreshInFlight = false;
        if (process.env.TMUX_PANE !== pane) return;
        const prevValue = tmuxClientCache.pane === pane ? tmuxClientCache.value : undefined;
        tmuxClientCache = {
          pane,
          value: err ? prevValue : parseTmuxClient(stdout),
          refreshedAt: Date.now(),
        };
      }
    );
  } catch {
    tmuxClientRefreshInFlight = false;
    if (process.env.TMUX_PANE === pane) {
      const prevValue = tmuxClientCache.pane === pane ? tmuxClientCache.value : undefined;
      tmuxClientCache = { pane, value: prevValue, refreshedAt: Date.now() };
    }
  }
}

function getTmuxClient(now) {
  if (!process.env.TMUX || !process.env.TMUX_PANE) return undefined;
  const pane = process.env.TMUX_PANE;
  if (tmuxClientCache.pane !== pane) {
    tmuxClientCache = { pane, value: undefined, refreshedAt: 0 };
  }
  if (
    !tmuxClientRefreshInFlight &&
    (tmuxClientCache.refreshedAt === 0 ||
      now - tmuxClientCache.refreshedAt >= TMUX_CLIENT_REFRESH_INTERVAL_MS)
  ) {
    refreshTmuxClientAsync(pane);
  }
  return tmuxClientCache.value;
}

function warmProcessMetadataAsync() {
  refreshAncestryAsync();
  if (process.env.TMUX && process.env.TMUX_PANE) {
    refreshTmuxClientAsync(process.env.TMUX_PANE);
  }
}

function getProcessMetadata(core) {
  const now = Date.now();
  let ancestry = ancestryCache;

  if (!ancestry) {
    if (ancestryRetryAfterMs === 0) {
      const resolved = buildAncestryFromSnapshot(getProcessSnapshotSync());
      if (resolved.pidChain.length > 0) {
        ancestryCache = resolved;
        ancestry = resolved;
      } else {
        ancestryRetryAfterMs = now + ANCESTRY_RETRY_COOLDOWN_MS;
      }
    } else if (now >= ancestryRetryAfterMs) {
      refreshAncestryAsync();
    }
  }

  const entries = ancestry ? ancestry.entries : [];
  // The installer stages this runtime before the core, so an older core may still be loaded.
  // biome-ignore format: preserve source regex contract in pi-extension-core.test.js and omp-extension-core.test.js
  const sourcePid = core && typeof core.pickSourcePid === "function"
    ? core.pickSourcePid(entries, process.platform)
    : entries.find((entry) => entry.isTerminal || entry.isEditor)?.pid ?? 0;

  return {
    cwd: process.cwd(),
    sourcePid: sourcePid || undefined,
    pidChain: ancestry && ancestry.pidChain.length > 0 ? ancestry.pidChain.slice() : [process.pid],
    editor: ancestry ? ancestry.editor : undefined,
    tmuxSocket: readTmuxSocket(),
    tmuxClient: getTmuxClient(now),
  };
}

function attachExtension(agentApi, core) {
  core.attach(agentApi, {
    shouldReport: (ctx) => core.shouldReport(ctx),
    buildPayload: ({ state, event, nativeEvent, ctx }) =>
      core.buildPayload({
        state,
        event,
        nativeEvent,
        ctx,
        metadata: getProcessMetadata(core),
        agentPid: process.pid,
      }),
    postState,
  });
  if (
    !core ||
    typeof core.parseMode !== "function" ||
    core.parseMode(process.argv) === "interactive"
  ) {
    warmProcessMetadataAsync();
  }
}

const api = {
  attachExtension,
  getProcessMetadata,
  postState,
  readRuntimePort,
};

module.exports = api;
module.exports.default = api;
