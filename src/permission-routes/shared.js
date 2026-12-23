"use strict";

const { getFamilyConfig } = require("../../agents/opencode-family");
const { CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("../../hooks/server-config");
const { readCodexClientEphemeral } = require("../codex-session-persistence");
const { resolveDshCarrier } = require("../dsh-carrier");
const { stripRemoteProcessMetadata } = require("../remote-process-metadata");
const { CODEX_OFFICIAL_HOOK_SOURCE } = require("../server-codex-official-turns");

const CLIENT_DISCONNECTED_OPTIONS = Object.freeze({
  disposition: Object.freeze({ reason: "agent_gone", decided: false }),
});

const DSH_REASON_MAX_CHARS = 500;

function normalizeString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizePositiveInteger(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function boundedPermissionLogValue(value) {
  if (typeof value !== "string") return "(invalid)";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII/C1 control characters from log text
  const clean = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim();
  if (!clean) return "(empty)";
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

function normalizeOpencodeFamilySessionId(agentId, value) {
  const config = getFamilyConfig(agentId);
  if (!config || typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  return raw.startsWith(config.sessionIdPrefix) ? raw : `${config.sessionIdPrefix}${raw}`;
}

function normalizeDshReason(value) {
  if (typeof value !== "string") return null;
  let text = value
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII/C1 control characters from display reason
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  if (text.length > DSH_REASON_MAX_CHARS) {
    text = `${text.slice(0, DSH_REASON_MAX_CHARS - 1).trimEnd()}…`;
  }
  return text;
}

function buildTerminalIdentityFields(sessionOptions) {
  const opts = sessionOptions || {};
  return {
    sourcePid: opts.sourcePid || null,
    cwd: opts.cwd || "",
    agentPid: opts.agentPid || null,
    pidChain: opts.pidChain || null,
    tmuxSocket: opts.tmuxSocket || null,
    tmuxClient: opts.tmuxClient || null,
    orcaPaneKey: opts.orcaPaneKey || null,
  };
}

function applyBaseProcessSessionOptions(
  options,
  data,
  applyTerminalSessionOptions,
  { includeLegacyAgentPid = false } = {}
) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const rawAgentPid = includeLegacyAgentPid
    ? (data.agent_pid ?? data.claude_pid ?? data.cursor_pid)
    : data.agent_pid;
  const agentPid = normalizePositiveInteger(rawAgentPid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;

  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  applyTerminalSessionOptions(options, data);
}

// Every build*PermissionSessionOptions below takes `remoteProfile` and
// `wslSourced` for one reason: their result is spread straight into
// ctx.updateSession (and into the permEntry that focus/liveness reads), so this
// is the single choke point where a PID from the Remote SSH ingress or from a
// WSL hook would otherwise become local session state. See
// remote-process-metadata.js for why `orcaPaneKey`/`cwd`/`host` survive.
function buildCodexPermissionSessionOptions(
  data,
  remoteProfile,
  wslSourced,
  applyTerminalSessionOptions
) {
  const options = {
    agentId: "codex",
    hookSource: CODEX_OFFICIAL_HOOK_SOURCE,
  };
  const ephemeral = readCodexClientEphemeral(
    data,
    data.hook_source === CODEX_OFFICIAL_HOOK_SOURCE && !remoteProfile && !wslSourced && !data.host
  );
  if (typeof ephemeral === "boolean") options.codexClientEphemeral = ephemeral;
  if (ephemeral === false) options.transcriptPath = data.transcript_path;

  applyBaseProcessSessionOptions(options, data, applyTerminalSessionOptions, {
    includeLegacyAgentPid: true,
  });
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  const platform = normalizeString(data.platform);
  const model = normalizeString(data.model);
  const editor = data.editor === "code" || data.editor === "cursor" ? data.editor : null;
  const codexOriginator = normalizeString(data.codex_originator);
  const codexSource = normalizeString(data.codex_source);
  const codexSessionRole = normalizeString(data.codex_session_role);
  const codexAgentNickname = normalizeString(data.codex_agent_nickname);
  const codexAgentRole = normalizeString(data.codex_agent_role);
  const codexParentThreadId = normalizeString(data.codex_parent_thread_id);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  if (platform) options.platform = platform;
  if (model) options.model = model;
  if (editor) options.editor = editor;
  if (codexOriginator) options.codexOriginator = codexOriginator;
  if (codexSource) options.codexSource = codexSource;
  if (codexSessionRole) options.codexSessionRole = codexSessionRole;
  if (codexAgentNickname) options.codexAgentNickname = codexAgentNickname;
  if (codexAgentRole) options.codexAgentRole = codexAgentRole;
  if (codexParentThreadId) options.codexParentThreadId = codexParentThreadId;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildQwenCodePermissionSessionOptions(
  data,
  remoteProfile,
  wslSourced,
  applyTerminalSessionOptions
) {
  const options = { agentId: "qwen-code" };
  applyBaseProcessSessionOptions(options, data, applyTerminalSessionOptions, {
    includeLegacyAgentPid: true,
  });
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  const platform = normalizeString(data.platform);
  const model = normalizeString(data.model);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  if (platform) options.platform = platform;
  if (model) options.model = model;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildCopilotPermissionSessionOptions(
  data,
  remoteProfile,
  wslSourced,
  applyTerminalSessionOptions
) {
  const options = { agentId: "copilot-cli" };
  applyBaseProcessSessionOptions(options, data, applyTerminalSessionOptions);
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildHermesPermissionSessionOptions(
  data,
  remoteProfile,
  wslSourced,
  applyTerminalSessionOptions
) {
  const options = { agentId: "hermes" };
  applyBaseProcessSessionOptions(options, data, applyTerminalSessionOptions);
  const cwd = normalizeString(data.cwd);
  if (cwd) options.cwd = cwd;
  const editor = normalizeString(data.editor);
  if (editor) options.editor = editor;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildZcodePermissionSessionOptions(
  data,
  remoteProfile,
  wslSourced,
  applyTerminalSessionOptions
) {
  const options = { agentId: "zcode" };
  applyBaseProcessSessionOptions(options, data, applyTerminalSessionOptions);
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  const model = normalizeString(data.model);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  if (model) options.model = model;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildDshPermissionSessionOptions(
  data,
  remoteProfile,
  wslSourced,
  applyTerminalSessionOptions
) {
  const options = { agentId: "deepseek-harness" };
  applyBaseProcessSessionOptions(options, data, applyTerminalSessionOptions);
  const cwd = normalizeString(data.cwd);
  if (cwd) options.cwd = cwd;
  // The permission card may arrive before any session lifecycle event, so the
  // desktop carrier has to land on the permission record itself. That record
  // is what `buildPermissionFocusEntry` copies into the fallback focus entry.
  const carrier = resolveDshCarrier({
    agentId: "deepseek-harness",
    hookSource: normalizeString(data.hook_source),
    value: data.dsh_carrier,
    remoteProfile,
    wslSourced,
  });
  if (carrier) options.dshCarrier = carrier;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function sendPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendPiPermissionAllow(res) {
  const responseBody = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow" },
    },
  });
  res.writeHead(200, {
    "Content-Type": "application/json",
    [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
  });
  res.end(responseBody);
}

module.exports = {
  CLIENT_DISCONNECTED_OPTIONS,
  normalizeString,
  normalizePositiveInteger,
  boundedPermissionLogValue,
  normalizeOpencodeFamilySessionId,
  normalizeDshReason,
  buildTerminalIdentityFields,
  buildCodexPermissionSessionOptions,
  buildQwenCodePermissionSessionOptions,
  buildCopilotPermissionSessionOptions,
  buildHermesPermissionSessionOptions,
  buildZcodePermissionSessionOptions,
  buildDshPermissionSessionOptions,
  sendPermissionNoDecision,
  sendPiPermissionAllow,
};
