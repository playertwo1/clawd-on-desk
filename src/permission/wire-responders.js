// src/permission/wire-responders.js — Permission wire payload builders & HTTP/bridge responders

const http = require("http");
const { CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("../../hooks/server-config");
const {
  normalizeOpencodeFamilyBridgeUrl,
  isValidOpencodeFamilyBridgeToken,
} = require("../opencode-family-bridge-url");

function sanitizeCodexPermissionDecision(decisionOrBehavior, message) {
  const source =
    typeof decisionOrBehavior === "string"
      ? { behavior: decisionOrBehavior, message }
      : decisionOrBehavior && typeof decisionOrBehavior === "object"
        ? decisionOrBehavior
        : null;
  if (!source) return null;

  const behavior =
    source.behavior === "deny" ? "deny" : source.behavior === "allow" ? "allow" : null;
  if (!behavior) return null;

  const decision = { behavior };
  if (behavior === "deny" && typeof source.message === "string" && source.message) {
    decision.message = source.message;
  }
  return decision;
}

function buildCodexPermissionResponseBody(decisionOrBehavior, message) {
  const decision = sanitizeCodexPermissionDecision(decisionOrBehavior, message);
  if (!decision) return "{}";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision,
    },
  });
}

function buildQwenCodePermissionResponseBody(decisionOrBehavior, message) {
  return buildCodexPermissionResponseBody(decisionOrBehavior, message);
}

const ZCODE_ELICITATION_INPUT_MAX_QUESTIONS = 16;
const ZCODE_ELICITATION_INPUT_MAX_ANSWERS = 16;
const ZCODE_ELICITATION_INPUT_MAX_BYTES = 65536;

function isZcodeElicitationUpdatedInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const questions = value.questions;
  if (
    !Array.isArray(questions) ||
    questions.length === 0 ||
    questions.length > ZCODE_ELICITATION_INPUT_MAX_QUESTIONS
  )
    return false;
  const questionTexts = new Set();
  for (const question of questions) {
    if (!question || typeof question !== "object" || Array.isArray(question)) return false;
    const text = typeof question.question === "string" ? question.question : "";
    if (!text) return false;
    questionTexts.add(text);
  }
  const answers = value.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false;
  const keys = Object.keys(answers);
  if (keys.length === 0 || keys.length > ZCODE_ELICITATION_INPUT_MAX_ANSWERS) return false;
  if (
    !keys.every(
      (key) =>
        typeof key === "string" &&
        key.length > 0 &&
        questionTexts.has(key) &&
        typeof answers[key] === "string" &&
        answers[key].length > 0
    )
  )
    return false;
  try {
    return Buffer.byteLength(JSON.stringify(value)) <= ZCODE_ELICITATION_INPUT_MAX_BYTES;
  } catch {
    return false;
  }
}

function buildZcodePermissionResponseBody(decisionOrBehavior, message) {
  const source =
    typeof decisionOrBehavior === "string"
      ? { behavior: decisionOrBehavior, message }
      : decisionOrBehavior && typeof decisionOrBehavior === "object"
        ? decisionOrBehavior
        : null;
  const decision = sanitizeCodexPermissionDecision(source, message);
  if (!decision) return "{}";
  if (
    decision.behavior === "allow" &&
    source &&
    isZcodeElicitationUpdatedInput(source.updatedInput)
  ) {
    decision.updatedInput = source.updatedInput;
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision,
    },
  });
}

function sanitizeAntigravityPermissionDecision(decisionOrBehavior, message) {
  const source =
    typeof decisionOrBehavior === "string"
      ? { decision: decisionOrBehavior, reason: message }
      : decisionOrBehavior && typeof decisionOrBehavior === "object"
        ? decisionOrBehavior
        : null;
  if (!source) return null;

  const raw =
    typeof source.decision === "string"
      ? source.decision
      : typeof source.behavior === "string"
        ? source.behavior
        : "";
  const decision =
    raw === "deny"
      ? "deny"
      : raw === "allow"
        ? "allow"
        : raw === "ask" || raw === "force_ask"
          ? raw
          : null;
  if (!decision) return null;

  const out = { decision };
  const reason =
    typeof source.reason === "string" && source.reason
      ? source.reason
      : typeof source.message === "string"
        ? source.message
        : "";
  if (reason && decision !== "allow") out.reason = reason;
  if (decision === "allow") out.allowTool = true;
  if (decision === "deny" && reason) out.denyReason = reason;
  return out;
}

function buildAntigravityPermissionResponseBody(decisionOrBehavior, message) {
  const decision = sanitizeAntigravityPermissionDecision(decisionOrBehavior, message);
  return decision ? JSON.stringify(decision) : "{}";
}

function sanitizeCopilotPermissionDecision(decisionOrBehavior, message) {
  const source =
    typeof decisionOrBehavior === "string"
      ? { behavior: decisionOrBehavior, message }
      : decisionOrBehavior && typeof decisionOrBehavior === "object"
        ? decisionOrBehavior
        : null;
  if (!source) return null;

  const behavior =
    source.behavior === "deny" ? "deny" : source.behavior === "allow" ? "allow" : null;
  if (!behavior) return null;

  const decision = { behavior };
  if (behavior === "deny" && typeof source.message === "string" && source.message) {
    decision.message = source.message;
  }
  return decision;
}

function buildCopilotPermissionResponseBody(decisionOrBehavior, message) {
  const decision = sanitizeCopilotPermissionDecision(decisionOrBehavior, message);
  return decision ? JSON.stringify(decision) : "{}";
}

function buildElicitationUpdatedInput(toolInput, answers) {
  const input = toolInput && typeof toolInput === "object" ? toolInput : {};
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const normalizedAnswers = {};

  for (const question of questions) {
    if (!question || typeof question.question !== "string" || !question.question) continue;
    const answer =
      answers && Object.hasOwn(answers, question.question) ? answers[question.question] : undefined;
    if (typeof answer === "string" && answer.trim()) {
      normalizedAnswers[question.question] = answer.trim();
    }
  }

  return {
    ...input,
    questions,
    answers: normalizedAnswers,
  };
}

function remapIndexedElicitationAnswers(toolInput, indexedAnswers) {
  const input = toolInput && typeof toolInput === "object" ? toolInput : {};
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const source =
    indexedAnswers && typeof indexedAnswers === "object" && !Array.isArray(indexedAnswers)
      ? indexedAnswers
      : {};
  const answers = {};
  for (let i = 0; i < questions.length; i++) {
    const question = questions[i];
    if (!question || typeof question.question !== "string" || !question.question) continue;
    if (!Object.hasOwn(source, String(i))) continue;
    answers[question.question] = source[String(i)];
  }
  return answers;
}

function validateAndRemapIndexedElicitationAnswers(toolInput, indexedAnswers) {
  const input = toolInput && typeof toolInput === "object" ? toolInput : {};
  const questions = Array.isArray(input.questions) ? input.questions : [];
  if (questions.length === 0) {
    return { ok: false, reason: "elicitation has no questions" };
  }
  if (!indexedAnswers || typeof indexedAnswers !== "object" || Array.isArray(indexedAnswers)) {
    return { ok: false, reason: "elicitation answers must be an indexed object" };
  }

  const sourceKeys = Object.keys(indexedAnswers);
  const expectedKeys = questions.map((_question, index) => String(index));
  if (
    sourceKeys.length !== expectedKeys.length ||
    sourceKeys.some((key) => !expectedKeys.includes(key))
  ) {
    return { ok: false, reason: "elicitation answers do not match all questions" };
  }

  const seenWireQuestions = new Set();
  const answers = {};
  for (let i = 0; i < questions.length; i++) {
    const question = questions[i];
    const wireQuestion = question && typeof question.question === "string" ? question.question : "";
    if (!wireQuestion || seenWireQuestions.has(wireQuestion)) {
      return { ok: false, reason: "elicitation questions have invalid or duplicate wire keys" };
    }
    seenWireQuestions.add(wireQuestion);
    const answer = indexedAnswers[String(i)];
    if (typeof answer !== "string" || !answer.trim()) {
      return { ok: false, reason: `elicitation answer ${i} is empty` };
    }
    answers[wireQuestion] = answer.trim();
  }
  return { ok: true, answers };
}

function createWireResponders(state) {
  const { permLog } = state;

  function replyOpencodeFamilyPermission({
    agentId,
    bridgeUrl,
    bridgeToken,
    requestId,
    reply,
    toolName,
  }) {
    const tag = agentId || "opencode-family";
    const normalizedBridgeUrl = normalizeOpencodeFamilyBridgeUrl(bridgeUrl);
    const validBridgeToken = isValidOpencodeFamilyBridgeToken(bridgeToken);
    if (!normalizedBridgeUrl || !validBridgeToken || !requestId) {
      const missing = !normalizedBridgeUrl
        ? "valid bridgeUrl"
        : !validBridgeToken
          ? "valid bridgeToken"
          : "requestId";
      permLog(`${tag} reply skipped: missing ${missing}`);
      return;
    }
    const fullUrl = `${normalizedBridgeUrl}/reply`;
    permLog(
      `${tag} reply: tool=${toolName || "?"} request=${requestId} reply=${reply} url=${fullUrl}`
    );

    let parsed;
    try {
      parsed = new URL(fullUrl);
    } catch {
      permLog(`${tag} reply skipped: invalid bridge URL ${fullUrl}`);
      return;
    }
    const body = JSON.stringify({ request_id: requestId, reply });
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Authorization: `Bearer ${bridgeToken}`,
        },
        timeout: 5000,
        family: 4,
      },
      (res) => {
        let respBody = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (respBody.length < 500) respBody += chunk;
        });
        res.on("end", () => {
          permLog(
            `${tag} reply status=${res.statusCode} request=${requestId} body=${respBody.trim() || "(empty)"}`
          );
        });
      }
    );
    req.on("error", (err) => {
      const info = err
        ? `code=${err.code || ""} errno=${err.errno || ""} syscall=${err.syscall || ""} msg=${err.message || ""}`
        : "null";
      permLog(`${tag} reply ERR ${info} request=${requestId}`);
    });
    req.on("timeout", () => {
      req.destroy();
      permLog(`${tag} reply timeout request=${requestId}`);
    });
    req.write(body);
    req.end();
  }

  function sendPermissionResponse(
    res,
    decisionOrBehavior,
    message,
    hookEventName = "PermissionRequest"
  ) {
    let decision;
    if (typeof decisionOrBehavior === "string") {
      decision = { behavior: decisionOrBehavior };
      if (message) decision.message = message;
    } else {
      decision = decisionOrBehavior;
    }
    const responseBody = JSON.stringify({
      hookSpecificOutput: { hookEventName, decision },
    });
    permLog(`response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
  }

  function sendNoDecisionResponse(res, reason = "", label = "permission") {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    if (reason) permLog(`${label} no-decision: ${reason}`);
    res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
    res.end();
    return true;
  }

  function sendCodexNoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "codex");
  }

  function sendCodexPermissionResponse(res, decisionOrBehavior, message) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = buildCodexPermissionResponseBody(decisionOrBehavior, message);
    if (responseBody === "{}") {
      return sendCodexNoDecisionResponse(res, "invalid decision");
    }
    permLog(`codex response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  function sendQwenCodeNoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "qwen-code");
  }

  function sendOpencodeV2Response(res, decision, message) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = JSON.stringify(message ? { decision, message } : { decision });
    permLog(`opencode-v2 response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  function sendOpencodeV2NoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "opencode-v2");
  }

  function sendQwenCodePermissionResponse(res, decisionOrBehavior, message) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = buildQwenCodePermissionResponseBody(decisionOrBehavior, message);
    if (responseBody === "{}") {
      return sendQwenCodeNoDecisionResponse(res, "invalid decision");
    }
    permLog(`qwen-code response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  function sendZcodeNoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "zcode");
  }

  function sendZcodePermissionResponse(res, decisionOrBehavior, message) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = buildZcodePermissionResponseBody(decisionOrBehavior, message);
    if (responseBody === "{}") {
      return sendZcodeNoDecisionResponse(res, "invalid decision");
    }
    permLog(`zcode response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  function sendCopilotNoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "copilot-cli");
  }

  function sendCopilotPermissionResponse(res, decisionOrBehavior, message) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = buildCopilotPermissionResponseBody(decisionOrBehavior, message);
    if (responseBody === "{}") {
      return sendCopilotNoDecisionResponse(res, "invalid decision");
    }
    permLog(`copilot-cli response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  function sendAntigravityNoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "antigravity");
  }

  function sendAntigravityPermissionResponse(res, decisionOrBehavior, message) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = buildAntigravityPermissionResponseBody(decisionOrBehavior, message);
    if (responseBody === "{}") {
      return sendAntigravityNoDecisionResponse(res, "invalid decision");
    }
    permLog(`antigravity response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  function sendHermesNoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "hermes");
  }

  function sendDshNoDecisionResponse(res, reason = "") {
    return sendNoDecisionResponse(res, reason, "dsh");
  }

  function sendDshPermissionResponse(res, responseObj) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = JSON.stringify(responseObj);
    permLog(`dsh response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  function sendHermesPermissionResponse(res, responseObj) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
    const responseBody = JSON.stringify(responseObj);
    permLog(`hermes response: ${responseBody}`);
    res.writeHead(200, {
      "Content-Type": "application/json",
      [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
    });
    res.end(responseBody);
    return true;
  }

  return {
    isZcodeElicitationUpdatedInput,
    buildElicitationUpdatedInput,
    remapIndexedElicitationAnswers,
    validateAndRemapIndexedElicitationAnswers,
    replyOpencodeFamilyPermission,
    sendPermissionResponse,
    sendNoDecisionResponse,
    sendCodexNoDecisionResponse,
    sendCodexPermissionResponse,
    sendQwenCodeNoDecisionResponse,
    sendOpencodeV2Response,
    sendOpencodeV2NoDecisionResponse,
    sendQwenCodePermissionResponse,
    sendZcodeNoDecisionResponse,
    sendZcodePermissionResponse,
    sendCopilotNoDecisionResponse,
    sendCopilotPermissionResponse,
    sendAntigravityNoDecisionResponse,
    sendAntigravityPermissionResponse,
    sendHermesNoDecisionResponse,
    sendDshNoDecisionResponse,
    sendDshPermissionResponse,
    sendHermesPermissionResponse,
  };
}

module.exports = {
  sanitizeCodexPermissionDecision,
  buildCodexPermissionResponseBody,
  buildQwenCodePermissionResponseBody,
  isZcodeElicitationUpdatedInput,
  buildZcodePermissionResponseBody,
  sanitizeAntigravityPermissionDecision,
  buildAntigravityPermissionResponseBody,
  sanitizeCopilotPermissionDecision,
  buildCopilotPermissionResponseBody,
  buildElicitationUpdatedInput,
  remapIndexedElicitationAnswers,
  validateAndRemapIndexedElicitationAnswers,
  createWireResponders,
};
