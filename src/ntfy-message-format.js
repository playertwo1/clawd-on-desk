"use strict";

const { redactAssistantOutputText } = require("./telegram-companion");

const TITLE_MAX = 120;
const BODY_MAX = 600;

const NTFY_LOCALES = Object.freeze({
  en: {
    done: "done",
    interrupted: "interrupted",
    finishedWithFolder: "{agent} finished in {folder}.",
    finishedGeneric: "{agent} finished.",
    interruptedWithFolder: "{agent} was interrupted in {folder}.",
    interruptedGeneric: "{agent} was interrupted.",
    testTitle: "Clawd on Desk - ntfy test",
    testBody: "This is a test notification from Clawd on Desk.",
    summaryTitle: "Clawd on Desk",
    summaryBodyOne: "1 more agent turn finished.",
    summaryBodyMany: "{n} more agent turns finished.",
  },
  zh: {
    done: "已完成",
    interrupted: "已中断",
    finishedWithFolder: "{agent} 已在 {folder} 完成。",
    finishedGeneric: "{agent} 已完成。",
    interruptedWithFolder: "{agent} 在 {folder} 已中断。",
    interruptedGeneric: "{agent} 已中断。",
    testTitle: "Clawd on Desk — ntfy 测试",
    testBody: "这是一条来自 Clawd on Desk 的测试通知。",
    summaryTitle: "Clawd on Desk",
    summaryBodyOne: "另有 1 个智能体回合已完成。",
    summaryBodyMany: "另有 {n} 个智能体回合已完成。",
  },
  "zh-TW": {
    done: "已完成",
    interrupted: "已中斷",
    finishedWithFolder: "{agent} 已在 {folder} 完成。",
    finishedGeneric: "{agent} 已完成。",
    interruptedWithFolder: "{agent} 在 {folder} 已中斷。",
    interruptedGeneric: "{agent} 已中斷。",
    testTitle: "Clawd on Desk — ntfy 測試",
    testBody: "這是一則來自 Clawd on Desk 的測試通知。",
    summaryTitle: "Clawd on Desk",
    summaryBodyOne: "另有 1 個代理回合已完成。",
    summaryBodyMany: "另有 {n} 個代理回合已完成。",
  },
  ko: {
    done: "완료",
    interrupted: "중단됨",
    finishedWithFolder: "{agent}가 {folder}에서 작업을 마쳤습니다.",
    finishedGeneric: "{agent}가 작업을 마쳤습니다.",
    interruptedWithFolder: "{agent}가 {folder}에서 중단되었습니다.",
    interruptedGeneric: "{agent}가 중단되었습니다.",
    testTitle: "Clawd on Desk — ntfy 테스트",
    testBody: "Clawd on Desk에서 보낸 테스트 알림입니다.",
    summaryTitle: "Clawd on Desk",
    summaryBodyOne: "추가 에이전트 턴 1개가 완료되었습니다.",
    summaryBodyMany: "추가 에이전트 턴 {n}개가 완료되었습니다.",
  },
  ja: {
    done: "完了",
    interrupted: "中断",
    finishedWithFolder: "{agent} が {folder} で完了しました。",
    finishedGeneric: "{agent} が完了しました。",
    interruptedWithFolder: "{agent} が {folder} で中断しました。",
    interruptedGeneric: "{agent} が中断しました。",
    testTitle: "Clawd on Desk — ntfy テスト",
    testBody: "Clawd on Desk からのテスト通知です。",
    summaryTitle: "Clawd on Desk",
    summaryBodyOne: "ほか 1 件のエージェントターンが完了しました。",
    summaryBodyMany: "ほか {n} 件のエージェントターンが完了しました。",
  },
  "pt-BR": {
    done: "concluída",
    interrupted: "interrompida",
    finishedWithFolder: "{agent} concluiu em {folder}.",
    finishedGeneric: "{agent} concluiu.",
    interruptedWithFolder: "{agent} foi interrompido em {folder}.",
    interruptedGeneric: "{agent} foi interrompido.",
    testTitle: "Clawd on Desk - teste ntfy",
    testBody: "Esta é uma notificação de teste do Clawd on Desk.",
    summaryTitle: "Clawd on Desk",
    summaryBodyOne: "Mais 1 turno de agente concluído.",
    summaryBodyMany: "Mais {n} turnos de agente concluídos.",
  },
  es: {
    done: "completada",
    interrupted: "interrumpida",
    finishedWithFolder: "{agent} terminó en {folder}.",
    finishedGeneric: "{agent} terminó.",
    interruptedWithFolder: "{agent} se interrumpió en {folder}.",
    interruptedGeneric: "{agent} se interrumpió.",
    testTitle: "Clawd on Desk - prueba ntfy",
    testBody: "Esta es una notificación de prueba de Clawd on Desk.",
    summaryTitle: "Clawd on Desk",
    summaryBodyOne: "1 turno más de agente completado.",
    summaryBodyMany: "{n} turnos más de agente completados.",
  },
});

const FALLBACK_AGENT_NAMES = Object.freeze({
  "claude-code": "Claude Code",
  codex: "Codex",
  "copilot-cli": "Copilot",
  "cursor-agent": "Cursor Agent",
  "gemini-cli": "Gemini",
  "antigravity-cli": "Antigravity",
  "kiro-cli": "Kiro",
  "kimi-cli": "Kimi",
  opencode: "OpenCode",
  mimocode: "MiMo Code",
  codebuddy: "CodeBuddy",
  workbuddy: "WorkBuddy",
  "grok-build": "Grok Build",
  pi: "Pi",
  openclaw: "OpenClaw",
});

function getLocale(lang) {
  return NTFY_LOCALES[lang] || NTFY_LOCALES.en;
}

function clipUtf16SafeWithEllipsis(text, maxLen) {
  const raw = typeof text === "string" ? text : "";
  if (maxLen <= 0) return "";
  if (raw.length <= maxLen) return raw;
  if (maxLen === 1) return "…";
  let cut = maxLen - 1;
  // Avoid leaving an isolated high surrogate at the cut boundary.
  const code = raw.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${raw.slice(0, cut)}…`;
}

function sanitizeHeaderTitle(text) {
  const flattened = String(text == null ? "" : text)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character matching
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const redacted = redactAssistantOutputText(flattened);
  return clipUtf16SafeWithEllipsis(redacted || "Clawd on Desk", TITLE_MAX);
}

function encodeHeaderTitle(title) {
  const clean = sanitizeHeaderTitle(title);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function sanitizeBodyText(text) {
  const redacted = redactAssistantOutputText(text);
  return clipUtf16SafeWithEllipsis(redacted, BODY_MAX);
}

function genericFolderName(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (Object.prototype.hasOwnProperty.call(entry, "displayFolder")) {
    const df = typeof entry.displayFolder === "string" ? entry.displayFolder.trim() : "";
    return redactAssistantOutputText(df);
  }
  const cwd = typeof entry.cwd === "string" ? entry.cwd.trim() : "";
  if (!cwd) return "";
  const parts = cwd.replace(/[\\/]+$/, "").split(/[\\/]/);
  return redactAssistantOutputText(parts[parts.length - 1] || "");
}

function genericAgentName(entry) {
  if (!entry || typeof entry !== "object") return "Agent";
  const raw =
    (typeof entry.agentName === "string" && entry.agentName.trim()) ||
    FALLBACK_AGENT_NAMES[entry.agentId] ||
    (typeof entry.agentId === "string" && entry.agentId.trim()) ||
    "Agent";
  return redactAssistantOutputText(raw) || "Agent";
}

function buildCompletionMessage(entry, options = {}) {
  const loc = getLocale(options.lang);
  const includeOutput = options.includeOutput === true;
  const interrupted = entry && entry.badge === "interrupted";
  const agent = genericAgentName(entry);
  const folder = genericFolderName(entry);
  const statusWord = interrupted ? loc.interrupted : loc.done;

  const rawTitle = folder ? `${agent} - ${folder} (${statusWord})` : `${agent} (${statusWord})`;
  const title = sanitizeHeaderTitle(rawTitle);

  const template = interrupted
    ? folder
      ? loc.interruptedWithFolder
      : loc.interruptedGeneric
    : folder
      ? loc.finishedWithFolder
      : loc.finishedGeneric;
  const summaryLine = template.replace("{agent}", agent).replace("{folder}", folder);

  let rawBody = summaryLine;
  if (includeOutput && entry && typeof entry.assistantLastOutput === "string") {
    const redactedOutput = redactAssistantOutputText(entry.assistantLastOutput);
    if (redactedOutput) {
      rawBody = `${summaryLine}\n\n${redactedOutput}`;
    }
  }
  const body = sanitizeBodyText(rawBody) || summaryLine;

  return {
    title,
    body,
    priority: interrupted ? "high" : "default",
    carriesOutput: includeOutput && rawBody !== summaryLine,
  };
}

function buildTestMessage(options = {}) {
  const loc = getLocale(options.lang);
  return {
    title: sanitizeHeaderTitle(loc.testTitle),
    body: sanitizeBodyText(loc.testBody),
    priority: "default",
    carriesOutput: false,
  };
}

function buildRateLimitSummaryMessage(count, options = {}) {
  const loc = getLocale(options.lang);
  const n = Math.max(1, Math.floor(Number(count) || 1));
  const body = n === 1 ? loc.summaryBodyOne : loc.summaryBodyMany.replace("{n}", String(n));
  return {
    title: sanitizeHeaderTitle(loc.summaryTitle),
    body: sanitizeBodyText(body),
    priority: "default",
    carriesOutput: false,
  };
}

module.exports = {
  TITLE_MAX,
  BODY_MAX,
  NTFY_LOCALES,
  clipUtf16SafeWithEllipsis,
  sanitizeHeaderTitle,
  encodeHeaderTitle,
  sanitizeBodyText,
  genericFolderName,
  genericAgentName,
  buildCompletionMessage,
  buildTestMessage,
  buildRateLimitSummaryMessage,
};
