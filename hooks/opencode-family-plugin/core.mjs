// Clawd on Desk — opencode-family plugin core
//
// Shared runtime for opencode-derived hosts (opencode, mimocode, …). Runs
// inside the host process (Bun CLI/TUI or Node-based Desktop sidecar) and forwards session/tool events to
// the Clawd loopback server (runtime.json, then legacy 23333-23337).
//
// This module is IMPORTED by the thin per-agent entries
// (hooks/opencode-plugin/index.mjs, hooks/mimocode-plugin/index.mjs) and is
// never registered as a plugin directory itself, so — unlike the entries — it
// may freely use named exports (#413 only constrains the entry module, whose
// namespace the host's legacy loader iterates with Object.values()).
//
// Each entry calls createOpencodeFamilyPlugin() exactly ONCE at module
// evaluation ("one state instance per entry-module evaluation"). Re-creating
// per plugin invocation would wipe the dedup/parent maps, leak the previous
// reverse bridge (it has no production shutdown path — the server dies with
// the host process), and strand in-flight permission requests that hold the
// old bridge URL/token.
//
// Design invariants (unchanged from the original opencode plugin):
//   - Zero dependencies (runtime fetch + Node built-ins + Bun.serve when present)
//   - fire-and-forget: event hook never awaits the fetch, so slow/broken Clawd
//     cannot stall the host
//   - same-state dedup — consecutive identical states skip POST
//   - self-healing state port discovery: cache hit skips I/O; on miss we read
//     runtime.json, then fall back to a full SERVER_PORTS scan
//
// Phase 2 bridge (permission replies):
//   Default TUI: the host does NOT bind an external HTTP listener (verified via
//   Phase 2 Spike — ctx.serverUrl is a phantom URL, ctx.client.fetch is bound
//   to Server.Default().fetch() in-process), so calls back to the host never
//   leave the Bun process. Under `opencode serve` / `opencode web` (including
//   `--hostname 0.0.0.0`) Server.url is the real listening address instead, so
//   ctx.client becomes an ordinary HTTP client and every call back to the host
//   is a real request routed by the host process's Bun fetch — which honors
//   HTTP_PROXY / NO_PROXY and does NOT auto-bypass the proxy for 127.0.0.1,
//   localhost or 0.0.0.0. A user NO_PROXY that lists only localhost/127.0.0.1
//   therefore hands requests to a wildcard listen address to a proxy that may
//   not be able to route them back to this machine; resolveLoopbackBaseUrl()
//   rewrites the wildcard host to loopback per call (0.0.0.0 → 127.0.0.1,
//   [::] → [::1]) so replies take the same 127.0.0.1 path the plugin's own
//   Clawd POSTs use.
//   Clawd cannot call the host's REST API directly from outside the process in
//   either mode: the default TUI binds no listener Clawd could reach, and under
//   `serve` / `web` Clawd neither knows the listen address nor holds the server
//   password. So both modes go through a tiny loopback bridge started here:
//   Clawd POSTs decisions to the bridge, and the bridge calls
//   ctx.client._client.post() — the same router that `opencode serve` exposes
//   externally. CLI/TUI uses Bun.serve(); Desktop's Electron utilityProcess runs
//   the sidecar under Node, so it uses node:http with the same Web Request
//   handler. A random 32-byte hex token gates the bridge endpoint since
//   localhost TCP is visible to any process on the machine. Permission POSTs
//   never send that token to a scanned/cached responder: they require the live,
//   owner-only runtime.json target. This is a same-OS-user trust boundary, not
//   isolation from another malicious process already running as the same user.

import { createHash } from "crypto";
import { readFileSync, realpathSync, statSync } from "fs";
import { homedir, platform } from "os";
import { basename, dirname, join } from "path";
import { fileURLToPath } from "url";
import {
  readPermissionRuntimePort as readPermissionRuntimePortAt,
  readRuntimePort as readRuntimePortAt,
} from "./runtime-transport.mjs";
import { createOpencodeFamilyPluginImpl } from "./v1-factory.mjs";
import { createOpencodeFamilyPluginV2Impl } from "./v2-factory.mjs";

const CLAWD_DIR = join(homedir(), ".clawd");
const RUNTIME_CONFIG_PATH = join(CLAWD_DIR, "runtime.json");

// Orca hosts its terminals in a detached daemon that the process walk below can
// never reach, so the pane key from the environment is the only handle on the tab
// that has to come forward. Derived per POST rather than during the walk so it
// survives the events where the walk has not finished or failed. Duplicated
// rather than imported because this plugin ships standalone; NESTED_TERMINAL_ENV
// in hooks/shared-process.js carries the reasoning for each entry.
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

export function orcaPaneKeyFromEnv(env = process.env) {
  if (!env || env.TERM_PROGRAM !== "Orca") return null;
  if (NESTED_TERMINAL_ENV.some((key) => env[key])) return null;
  const paneKey = String(env.ORCA_PANE_KEY || "").trim();
  if (!paneKey || paneKey.length > 256 || !/^[\w-]+:[\w-]+$/.test(paneKey)) return null;
  return paneKey;
}

export function readRuntimePort() {
  return readRuntimePortAt(RUNTIME_CONFIG_PATH);
}

export function readPermissionRuntimePort() {
  return readPermissionRuntimePortAt(RUNTIME_CONFIG_PATH);
}

// Process tree walk config — mirrors hooks/clawd-hook.js exactly, minus the
// Claude-specific detection. See docs/plans/plan-opencode-integration.md Phase 4.
// Spike confirmed (2026-04-05): plugin runs in-process with the host, so walk
// starts at process.pid. Observed chains on Windows:
//   WT:         <host>.exe → node.exe → powershell.exe → windowsterminal.exe
//   Antigravity: <host>.exe → node.exe → pwsh.exe → antigravity.exe(×2) → explorer.exe
const TERMINAL_NAMES_WIN = new Set([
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
]);
// Desktop hosts embed/launch the opencode process but may themselves have been
// started from an editor terminal. Once the walk enters one of these Electron
// process groups, keep the outermost same-name host and stop before escaping to
// the PowerShell/Code process that launched the app.
const GUI_HOST_NAMES_WIN = new Set(["openchamber.exe"]);
const TERMINAL_NAMES_MAC = new Set([
  "terminal",
  "iterm2",
  "alacritty",
  "wezterm-gui",
  "kitty",
  "hyper",
  "tabby",
  "warp",
  "ghostty",
]);
const TERMINAL_NAMES_LINUX = new Set([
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
]);
const SYSTEM_BOUNDARY_WIN = new Set([
  "explorer.exe",
  "services.exe",
  "winlogon.exe",
  "svchost.exe",
]);
const SYSTEM_BOUNDARY_MAC = new Set(["launchd", "init", "systemd"]);
const SYSTEM_BOUNDARY_LINUX = new Set(["systemd", "init"]);
// Editor detection drives URI-scheme tab focus (code://, cursor://) in Clawd.
// Antigravity is NOT listed here — it's treated as a plain terminal window.
const EDITOR_MAP_WIN = { "code.exe": "code", "cursor.exe": "cursor" };
const EDITOR_MAP_MAC = { code: "code", cursor: "cursor" };
const EDITOR_MAP_LINUX = { code: "code", cursor: "cursor", "code-insiders": "code" };

export function resolveWindowsStableProcess(startPid, snapshot) {
  let pid = Number(startPid) || 0;
  let lastGoodPid = pid;
  let terminalPid = null;
  let guiHostPid = null;
  let detectedEditor = null;
  const pidChain = [];

  for (let i = 0; i < 10 && pid && pid > 1; i++) {
    const info = snapshot && snapshot.get(pid);
    if (!info) break;
    const name = String(info.name || "").toLowerCase();
    const parentPid = Number(info.ppid) || 0;

    // We have already reached the embedded app's outermost same-name process.
    // Do not let an editor/terminal used only to launch the GUI steal focus.
    if (guiHostPid && !GUI_HOST_NAMES_WIN.has(name)) break;

    pidChain.push(pid);
    if (!detectedEditor && EDITOR_MAP_WIN[name]) detectedEditor = EDITOR_MAP_WIN[name];
    if (SYSTEM_BOUNDARY_WIN.has(name)) break;
    if (GUI_HOST_NAMES_WIN.has(name)) guiHostPid = pid;
    else if (TERMINAL_NAMES_WIN.has(name)) terminalPid = pid;
    lastGoodPid = pid;
    if (!parentPid || parentPid === pid || parentPid <= 1) break;
    pid = parentPid;
  }

  return {
    stablePid: guiHostPid || terminalPid || lastGoodPid,
    pidChain,
    detectedEditor,
  };
}

// One PS spawn per resolve, not per ancestor — PowerShell cold-start (~270 ms)
// would dominate the walk otherwise. Returns empty Map on failure.
function getWindowsProcessSnapshot() {
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8", timeout: 3000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
    );
    const trimmed = (out || "").trim();
    if (!trimmed) return new Map();
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const map = new Map();
    for (const proc of list) {
      const pid = Number(proc && proc.ProcessId);
      if (!Number.isFinite(pid)) continue;
      map.set(pid, {
        name: typeof proc.Name === "string" ? proc.Name.toLowerCase() : "",
        ppid: Number(proc.ParentProcessId) || 0,
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

// Normalize ctx.serverUrl into a string with a trailing slash. The host passes
// a URL object in practice but we coerce defensively in case future versions
// hand us a plain string. Trailing slash lets Clawd concat cleanly:
//   `${server_url}permission/${request_id}/reply`
function normalizeServerUrl(raw) {
  if (!raw) return "";
  const s = String(raw);
  return s.endsWith("/") ? s : s + "/";
}

// Read ctx.client's configured baseUrl, or null when the client/config is
// unavailable or malformed. Never throws at the host — a missing configuration
// is treated exactly like "leave the client alone".
function readClientBaseUrl(client) {
  try {
    const config =
      client && client._client && typeof client._client.getConfig === "function"
        ? client._client.getConfig()
        : null;
    return config && typeof config.baseUrl === "string" && config.baseUrl ? config.baseUrl : null;
  } catch {
    return null;
  }
}

// #1065: under `opencode serve` / `opencode web` the host hands the plugin a
// real HTTP client whose baseUrl is the *listening* address. Connecting to a
// wildcard (0.0.0.0 / [::]) can reach the local machine directly, but it is a
// listen address, not a destination: when the host process sets HTTP_PROXY, Bun
// routes such requests through the proxy, and neither wildcard is auto-bypassed
// by a NO_PROXY that only lists localhost/127.0.0.1 — and the proxy may not be
// able to route the request back here. The plugin already POSTs to Clawd over
// 127.0.0.1, so a wildcard baseUrl is rewritten to loopback per call to take
// the same path. Every other host (including the TUI's in-process placeholder
// `localhost`) is left untouched.
// A concrete LAN bind (e.g. `--hostname 192.168.1.5`) is deliberately NOT
// rewritten: the server may not be listening on loopback, so a proxied host
// must add that address to NO_PROXY itself.
// Returns the per-call baseUrl override, or null when no rewrite is needed.
export function resolveLoopbackBaseUrl(client) {
  const configured = readClientBaseUrl(client);
  if (!configured) return null;
  let url;
  try {
    url = new URL(configured);
  } catch {
    return null;
  }
  let host;
  if (url.hostname === "0.0.0.0") host = "127.0.0.1";
  else if (url.hostname === "[::]") host = "[::1]";
  else return null;
  url.hostname = host;
  const rewritten = url.toString();
  // HeyApi joins the baseUrl and the route path directly, so drop any trailing
  // slash (the same normalization mergeConfigs applies) to avoid `//permission`.
  return rewritten.endsWith("/") ? rewritten.slice(0, -1) : rewritten;
}

// #830 context usage: opencode's message.updated events carry the session
// message on event.properties.info (a Message object). Only assistant
// messages carry tokens, and only once the step finishes: { input, output,
// reasoning, cache: { read, write } }. The host's own "Context view" shows
// the component sum INCLUDING reasoning (cache read + write, no `total` —
// `total` is an internal SessionV1 aggregate, never a message-token field),
// and Clawd mirrors that exact figure. Values are coerced like
// hooks/antigravity-context-usage.js (hosts may deliver JSON numbers as
// strings). Returns null when the payload has no usable numbers.
export function extractContextUsageUsed(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const parts = [tokens.input, tokens.output, tokens.reasoning]
    .filter((v) => v != null && Number.isFinite(Number(v)))
    .map(Number);
  const cache = tokens.cache;
  let cacheNum = 0;
  if (cache != null) {
    if (Number.isFinite(Number(cache))) {
      cacheNum = Number(cache);
    } else if (typeof cache === "object") {
      if (cache.read != null && Number.isFinite(Number(cache.read))) cacheNum += Number(cache.read);
      if (cache.write != null && Number.isFinite(Number(cache.write)))
        cacheNum += Number(cache.write);
    }
  }
  if (parts.length === 0 && cache == null) return null;
  return parts.reduce((a, b) => a + b, 0) + cacheNum;
}

// #1026 managed-layout inert gate.
//
// A managed generation under <home>/.clawd/integrations/opencode-family/<agent>/
// homes/<configHash>/generations/<bundleHash>/opencode-family-plugin/core.mjs
// is only "live" while its target owner record exists and points back at a
// still-present app source marker. If Clawd is deleted/moved without cleanup,
// the copied core must go inert — BEFORE the debug log is truncated, the PID
// tree is walked, the reverse bridge is started or any event handler is
// registered. This runs inside the host-invoked initializer, so the entry
// module still default-exports exactly one callable function (#413).
const MANAGED_TARGET_OWNER_LITERAL = "clawd-on-desk.opencode-family.target";
const MANAGED_CORE_LAYOUT_RE = /\/generations\/([0-9a-f]{64})\/opencode-family-plugin\/core\.mjs$/i;
const MANAGED_KNOWN_PATH_LIMIT = 16;

function managedIsAbsolute(value) {
  const normalized = String(value || "").replace(/\\/g, "/");
  return (
    normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
  );
}

// Full standalone owner validation for the copied runtime gate. Mirrors the
// installer/Doctor schema: a missing or corrupt record must go inert BEFORE any
// side effect. Returns null when live, or { reason, released } otherwise.
function managedOwnerProblem(owner, agentHome, config) {
  if (!owner || typeof owner !== "object" || Array.isArray(owner))
    return { reason: "owner-record-shape" };
  if (owner.owner !== MANAGED_TARGET_OWNER_LITERAL || owner.schema !== 1)
    return { reason: "owner-record-foreign" };
  if (config.agentId && owner.agentId !== config.agentId) return { reason: "owner-agent-mismatch" };

  const expectedHash = basename(agentHome).toLowerCase();
  if (typeof owner.configDirHash !== "string" || !/^[0-9a-f]{64}$/.test(owner.configDirHash)) {
    return { reason: "owner-config-hash-malformed" };
  }
  if (owner.configDirHash.toLowerCase() !== expectedHash) {
    return { reason: "owner-config-hash-mismatch" };
  }
  if (
    typeof owner.canonicalConfigDir !== "string" ||
    !owner.canonicalConfigDir ||
    !managedIsAbsolute(owner.canonicalConfigDir)
  ) {
    return { reason: "owner-canonical-config-dir" };
  }
  if (createHash("sha256").update(owner.canonicalConfigDir).digest("hex") !== owner.configDirHash) {
    return { reason: "owner-config-hash-inconsistent" };
  }

  if (
    !Array.isArray(owner.knownRegisteredPaths) ||
    owner.knownRegisteredPaths.length > MANAGED_KNOWN_PATH_LIMIT
  ) {
    return { reason: "owner-known-paths" };
  }
  const seen = new Set();
  for (const value of owner.knownRegisteredPaths) {
    if (typeof value !== "string" || !value || !managedIsAbsolute(value)) {
      return { reason: "owner-known-path-invalid" };
    }
    const canonical = managedCanonicalPath(value);
    if (canonical === null || seen.has(canonical)) return { reason: "owner-known-path-duplicate" };
    seen.add(canonical);
  }

  const root = owner.activeSourceRoot;
  const marker = owner.activeSourceMarker;
  if (root === null || root === undefined) {
    if (marker !== null && marker !== undefined) return { reason: "owner-released-pairing" };
    return { reason: "owner-record-released", released: true };
  }
  if (typeof root !== "string" || !root || !managedIsAbsolute(root))
    return { reason: "owner-source-root" };
  if (typeof marker !== "string" || !marker || !managedIsAbsolute(marker))
    return { reason: "owner-source-marker" };

  const pluginDirName =
    typeof config.pluginDirName === "string" && config.pluginDirName
      ? config.pluginDirName
      : typeof config.hookSource === "string"
        ? config.hookSource
        : "";
  if (!pluginDirName) return { reason: "owner-plugin-dir-unknown" };
  const fold = platform() === "win32" ? (value) => value.toLowerCase() : (value) => value;
  const markerSlashed = marker.replace(/\\/g, "/");
  if (fold(markerSlashed.slice(markerSlashed.lastIndexOf("/") + 1)) !== "index.mjs") {
    return { reason: "source-marker-shape" };
  }
  const markerDir = markerSlashed.slice(0, markerSlashed.lastIndexOf("/"));
  if (fold(markerDir.slice(markerDir.lastIndexOf("/") + 1)) !== fold(pluginDirName)) {
    return { reason: "source-marker-plugin-dir" };
  }
  const markerRoot = markerDir.slice(0, markerDir.lastIndexOf("/"));
  if (managedCanonicalPath(markerRoot) !== managedCanonicalPath(root)) {
    return { reason: "source-marker-root-mismatch" };
  }
  return null;
}

// Standalone canonical identity (the copied core cannot import Clawd modules).
// realpath resolves aliases; failure falls back to the lexical form, which is
// fine here because liveness already requires the marker to be a real file.
function managedCanonicalPath(value) {
  if (typeof value !== "string" || !value) return null;
  let resolved = value;
  try {
    resolved =
      typeof realpathSync.native === "function" ? realpathSync.native(value) : realpathSync(value);
  } catch {
    resolved = value;
  }
  let normalized = String(resolved).replace(/\\/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return platform() === "win32" ? normalized.toLowerCase() : normalized;
}

export function evaluateManagedLayoutGate(metaUrl, config = {}) {
  let corePath;
  try {
    corePath = fileURLToPath(metaUrl);
  } catch {
    return { mode: "source-direct", reason: "unresolvable-url" };
  }
  const normalized = String(corePath).replace(/\\/g, "/");
  if (!MANAGED_CORE_LAYOUT_RE.test(normalized)) return { mode: "source-direct" };

  // core.mjs → <gen>/opencode-family-plugin/core.mjs; owner.json lives three
  // parent directories up at homes/<configHash>/owner.json.
  const pluginDir = dirname(corePath);
  const genDir = dirname(pluginDir);
  const generationsDir = dirname(genDir);
  const agentHome = dirname(generationsDir);
  const ownerPath = join(agentHome, "owner.json");

  let owner;
  try {
    const text = readFileSync(ownerPath, "utf8");
    owner = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { mode: "inert", reason: "owner-record-missing", ownerPath };
  }
  // Full owner-schema validation (literal/schema/agent, 64-hex target hash,
  // absolute self-consistent canonicalConfigDir, bounded absolute history,
  // source pairing, exact marker structure) BEFORE any side effect.
  const problem = managedOwnerProblem(owner, agentHome, config);
  if (problem) return { mode: "inert", reason: problem.reason, ownerPath };
  // The marker must resolve to the expected regular file. A directory, a
  // dangling symlink, or any non-file must go inert (statSync follows links,
  // so a dangling symlink throws and a directory reports isFile()===false).
  try {
    const markerStat = statSync(owner.activeSourceMarker);
    if (!markerStat || typeof markerStat.isFile !== "function" || !markerStat.isFile()) {
      return { mode: "inert", reason: "source-marker-not-a-file", ownerPath };
    }
  } catch {
    return { mode: "inert", reason: "source-marker-missing", ownerPath };
  }
  return { mode: "managed-live", ownerPath };
}

/**
 * Create one family-plugin instance for a specific agent.
 *
 * The four identity params MUST match the agent's entry in
 * agents/opencode-family.js (a cross-check test asserts they cannot drift).
 * Everything else in this factory is agent-neutral within the opencode-family
 * wire contract.
 *
 * @param {object} config
 * @param {string} config.agentId          e.g. "opencode"
 * @param {string} config.hookSource       e.g. "opencode-plugin"
 * @param {string} config.logFileName      e.g. "opencode-plugin.log"
 * @param {string} config.sessionIdPrefix  e.g. "opencode:"
 * @returns {function} the plugin entrypoint (default-exported by the entry)
 */
export function resolveOpencodeServeAttachUrl(agentId, argv, value) {
  if (agentId !== "opencode" || !Array.isArray(argv)) return null;
  // The native release runs ["opencode", "serve", ...]; the Bun-compiled
  // build observed on Windows runs ["bun", "<embedded>.js", "serve", ...].
  // Only the first real command token counts, so a TUI directory argument can
  // never be mistaken for serve mode.
  const bundledScript = typeof argv[1] === "string" && /\.(?:c|m)?js$/i.test(argv[1]);
  let commandIndex = bundledScript ? 2 : 1;
  // OpenCode v1 accepts its global logging/boolean options before the command.
  // Consume only known options and their values; scanning for any later "serve"
  // would mistake an option value, TUI project, or another command's argument.
  while (commandIndex < argv.length) {
    const option = argv[commandIndex];
    if (option === "--log-level" || option === "--logLevel") {
      if (!/^(?:DEBUG|INFO|WARN|ERROR)$/.test(argv[commandIndex + 1])) return null;
      commandIndex += 2;
    } else if (/^--(?:log-level|logLevel)=(?:DEBUG|INFO|WARN|ERROR)$/.test(option)) {
      commandIndex++;
    } else if (/^--no-(?:print-logs|printLogs|pure)$/.test(option)) {
      // Negated booleans never consume the following token in yargs.
      commandIndex++;
    } else if (/^--(?:print-logs|printLogs|pure)(?:=(?:true|false))?$/.test(option)) {
      commandIndex++;
      if (!option.includes("=") && ["true", "false"].includes(argv[commandIndex])) commandIndex++;
    } else {
      break;
    }
  }
  if (argv[commandIndex] !== "serve") return null;
  try {
    const raw = String(value || "");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: pre-existing
    if (!raw || raw.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(raw)) return null;
    const url = new URL(raw);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      return null;
    if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
    if (url.hostname === "[::]") url.hostname = "[::1]";
    if (
      url.hostname !== "localhost" &&
      url.hostname !== "[::1]" &&
      !/^127(?:\.\d{1,3}){3}$/.test(url.hostname)
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export function createOpencodeFamilyPlugin(config) {
  return createOpencodeFamilyPluginImpl(config, {
    clawdDir: CLAWD_DIR,
    runtimeConfigPath: RUNTIME_CONFIG_PATH,
    coreMetaUrl: import.meta.url,
    orcaPaneKeyFromEnv,
    readPermissionRuntimePort,
    normalizeServerUrl,
    readClientBaseUrl,
    resolveWindowsStableProcess,
    getWindowsProcessSnapshot,
    resolveLoopbackBaseUrl,
    extractContextUsageUsed,
    evaluateManagedLayoutGate,
    resolveOpencodeServeAttachUrl,
    TERMINAL_NAMES_WIN,
    TERMINAL_NAMES_MAC,
    TERMINAL_NAMES_LINUX,
    SYSTEM_BOUNDARY_WIN,
    SYSTEM_BOUNDARY_MAC,
    SYSTEM_BOUNDARY_LINUX,
    EDITOR_MAP_WIN,
    EDITOR_MAP_MAC,
    EDITOR_MAP_LINUX,
  });
}

export function createOpencodeFamilyPluginV2(config) {
  return createOpencodeFamilyPluginV2Impl(config, {
    clawdDir: CLAWD_DIR,
    runtimeConfigPath: RUNTIME_CONFIG_PATH,
    coreMetaUrl: import.meta.url,
    extractContextUsageUsed,
    evaluateManagedLayoutGate,
    readRuntimePort,
    readPermissionRuntimePort,
  });
}
