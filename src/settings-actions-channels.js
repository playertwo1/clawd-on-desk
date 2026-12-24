"use strict";

// Settings → Messaging channel approval & notification commands (Telegram, Feishu, Slack, ntfy).
// Transport-agnostic: imports nothing from electron, settings-store, or settings-controller.

const { validateTelegramBotToken } = require("./telegram-approval-settings");
const {
  normalizeFeishuApproval,
  validateFeishuApproval,
  evaluateFeishuApprovalConfiguration,
  planFeishuCredentialWrite,
} = require("./feishu-approval-settings");
const { classifyFeishuApprovalRecipient } = require("./feishu-approval-recipient");
const { EVENTS: TELEGRAM_MIGRATION_EVENTS } = require("./telegram-migration-state");

// Only the Step-3 enable switch dispatches from the renderer since the
// migration card retired: turn-on tests native, turn-off disables. The
// legacy-enable / rollback transitions stay in the reducer for main-side
// integrity but are no longer renderer-callable.
const TELEGRAM_MIGRATION_RENDERER_EVENTS = new Set([
  TELEGRAM_MIGRATION_EVENTS.USER_TEST_NATIVE,
  TELEGRAM_MIGRATION_EVENTS.USER_DISABLE,
]);

async function telegramApprovalSetToken(payload, deps = {}) {
  const token =
    typeof payload === "string"
      ? payload
      : payload && typeof payload === "object"
        ? payload.token
        : "";
  const valid = validateTelegramBotToken(token);
  if (valid.status !== "ok") return valid;
  if (!deps || typeof deps.writeTelegramApprovalToken !== "function") {
    return {
      status: "error",
      message: "telegramApproval.setToken requires writeTelegramApprovalToken dep",
    };
  }
  const result = await deps.writeTelegramApprovalToken(valid.token);
  if (!result || result.status !== "ok") {
    return result || { status: "error", message: "Telegram bot token write failed" };
  }
  return { status: "ok", tokenStored: true };
}

function telegramApprovalStatus(_payload, deps = {}) {
  if (!deps || typeof deps.getTelegramApprovalStatus !== "function") {
    return {
      status: "error",
      message: "telegramApproval.status requires getTelegramApprovalStatus dep",
    };
  }
  const status = deps.getTelegramApprovalStatus();
  return { status: "ok", state: status || { status: "stopped" } };
}

function telegramApprovalTokenInfo(_payload, deps = {}) {
  if (!deps || typeof deps.getTelegramApprovalTokenInfo !== "function") {
    return {
      status: "error",
      message: "telegramApproval.tokenInfo requires getTelegramApprovalTokenInfo dep",
    };
  }
  const info = deps.getTelegramApprovalTokenInfo() || { configured: false, masked: "" };
  return {
    status: "ok",
    configured: info.configured === true,
    masked: typeof info.masked === "string" ? info.masked : "",
  };
}

// Telegram approval transport migration controller.
// All telegramMigration.* commands lock on the same `tgApproval` domain as the
// approval commands so they can't race against token writes.
function telegramMigrationSnapshot(_payload, deps = {}) {
  if (!deps || !deps.telegramMigration) {
    return { status: "error", message: "telegramMigration.snapshot requires controller dep" };
  }
  return { status: "ok", snapshot: deps.telegramMigration.getSnapshot() };
}

async function telegramMigrationDispatch(payload, deps = {}) {
  if (!deps || !deps.telegramMigration) {
    return { status: "error", message: "telegramMigration.dispatch requires controller dep" };
  }
  if (!payload || typeof payload.type !== "string") {
    return { status: "error", message: "telegramMigration.dispatch requires event.type" };
  }
  if (!TELEGRAM_MIGRATION_RENDERER_EVENTS.has(payload.type)) {
    return {
      status: "error",
      errorCode: "EVENT_NOT_ALLOWED",
      message: `telegramMigration.dispatch event ${payload.type} is not renderer-callable`,
      snapshot: deps.telegramMigration.getSnapshot(),
    };
  }
  const res = await deps.telegramMigration.dispatch({ type: payload.type });
  return res && res.ok
    ? { status: "ok", state: res.state, snapshot: deps.telegramMigration.getSnapshot() }
    : {
        status: "error",
        errorCode: res ? res.errorCode : "UNKNOWN",
        message: res && res.message,
        snapshot: deps.telegramMigration.getSnapshot(),
      };
}

telegramMigrationDispatch.lockKey = "tgApproval";

async function telegramApprovalSendTest(_payload, deps = {}) {
  if (!deps || typeof deps.sendTelegramApprovalTest !== "function") {
    return {
      status: "error",
      message: "telegramApproval.test requires sendTelegramApprovalTest dep",
    };
  }
  const result = await deps.sendTelegramApprovalTest();
  return result || { status: "error", message: "Telegram approval test returned no result" };
}

async function feishuApprovalSetSecrets(payload, deps = {}) {
  if (!deps || typeof deps.writeFeishuApprovalSecrets !== "function") {
    return {
      status: "error",
      message: "feishuApproval.setSecrets requires writeFeishuApprovalSecrets dep",
    };
  }
  if (typeof deps.getFeishuApprovalSecrets !== "function") {
    return {
      status: "error",
      message: "feishuApproval.setSecrets requires getFeishuApprovalSecrets dep",
    };
  }
  const config = normalizeFeishuApproval(deps.snapshot && deps.snapshot.feishuApproval);
  let current;
  try {
    current = deps.getFeishuApprovalSecrets();
  } catch {
    return { status: "error", code: "credentials-read-failed" };
  }
  if (current && typeof current.then === "function") {
    return { status: "error", code: "credentials-read-failed" };
  }
  const planned = planFeishuCredentialWrite(current, config.platform, payload);
  if (!planned.ok) return { status: "error", code: planned.code };
  // Pass the writer's result through untouched: it carries the `code` the
  // settings page localizes and the English detail naming the real cause.
  const result = await deps.writeFeishuApprovalSecrets(planned.nextBundle);
  if (!result || result.status !== "ok") {
    return (
      result || {
        status: "error",
        code: "write-failed",
        message: "Secrets write returned no result",
      }
    );
  }
  return { status: "ok", secretsStored: true };
}

function feishuApprovalSaveManualApprover(payload, deps = {}) {
  const input = payload && typeof payload === "object" ? payload : {};
  const idType = typeof input.idType === "string" ? input.idType.trim() : "";
  const approverId = typeof input.approverId === "string" ? input.approverId.trim() : "";
  const recipient = classifyFeishuApprovalRecipient(approverId, idType);
  if (recipient.kind === "email") {
    return { status: "error", code: "email-requires-lookup" };
  }
  if (recipient.kind === "invalid") {
    return { status: "error", code: recipient.code };
  }
  if (!new Set(["open_id", "user_id", "union_id"]).has(idType)) {
    return { status: "error", code: "invalid-id-type" };
  }
  if (recipient.kind !== "manual" || !recipient.approverId || recipient.approverId.length > 128) {
    return { status: "error", code: "missing-approver" };
  }
  if (typeof deps.getFeishuApprovalSecrets !== "function") {
    return { status: "error", code: "missing-credentials" };
  }
  const config = normalizeFeishuApproval(deps.snapshot && deps.snapshot.feishuApproval);
  let secrets;
  try {
    secrets = deps.getFeishuApprovalSecrets();
  } catch {
    return { status: "error", code: "credentials-read-failed" };
  }
  const saved = evaluateFeishuApprovalConfiguration(config, secrets, {
    requireEnabled: false,
    requireApprover: false,
  });
  if (!saved.ok) return { status: "error", code: saved.code };
  return {
    status: "ok",
    commit: {
      feishuApproval: {
        ...saved.config,
        idType: recipient.idType,
        approverId: recipient.approverId,
        approverSource: "manual",
        approverBoundPlatform: saved.identity.platform,
        approverBoundAppId: saved.identity.appId,
      },
    },
  };
}

function feishuApprovalUpdateConfig(payload, deps = {}) {
  const patch = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  const allowed = new Set(["enabled", "platform", "connectionTimeoutSeconds"]);
  if (!patch || Object.keys(patch).length === 0) {
    return { status: "error", code: "invalid-config-patch" };
  }
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) return { status: "error", code: "invalid-config-patch" };
  }

  const current = normalizeFeishuApproval(deps.snapshot && deps.snapshot.feishuApproval);
  const next = { ...current, ...patch };
  const validated = validateFeishuApproval(next);
  if (!validated || validated.status !== "ok") {
    return { status: "error", code: "invalid-config-patch" };
  }
  return {
    status: "ok",
    commit: { feishuApproval: next },
  };
}

function isFeishuLookupSignal(signal) {
  return (
    !!signal &&
    typeof signal === "object" &&
    typeof signal.aborted === "boolean" &&
    typeof signal.addEventListener === "function"
  );
}

function feishuLookupResult(result) {
  if (result && result.status === "ok") return { status: "ok" };
  return result && typeof result.code === "string"
    ? { status: "error", code: result.code }
    : { status: "error" };
}

async function saveFeishuApproverByEmail(payload, deps = {}) {
  const input = payload && typeof payload === "object" ? payload : {};
  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (classifyFeishuApprovalRecipient(email, "open_id").kind !== "email") {
    return { status: "error", code: "invalid-email" };
  }
  if (!isFeishuLookupSignal(input.signal)) {
    return { status: "error", code: "lookup-failed" };
  }

  let rawConfig;
  let secrets;
  let secretsRevision;
  try {
    rawConfig =
      typeof deps.getFeishuApprovalPrefs === "function"
        ? deps.getFeishuApprovalPrefs()
        : deps.snapshot && deps.snapshot.feishuApproval;
    secrets =
      typeof deps.getFeishuApprovalSecrets === "function" ? deps.getFeishuApprovalSecrets() : null;
    secretsRevision =
      typeof deps.getFeishuApprovalSecretsRevision === "function"
        ? deps.getFeishuApprovalSecretsRevision()
        : 0;
  } catch {
    return { status: "error", code: "lookup-failed" };
  }
  if (
    (rawConfig && typeof rawConfig.then === "function") ||
    (secrets && typeof secrets.then === "function") ||
    (secretsRevision && typeof secretsRevision.then === "function")
  ) {
    return { status: "error", code: "lookup-failed" };
  }
  const config = normalizeFeishuApproval(rawConfig);
  const saved = evaluateFeishuApprovalConfiguration(config, secrets, {
    requireEnabled: false,
    requireApprover: false,
  });
  if (!saved.ok) return { status: "error", code: saved.code };
  if (input.signal.aborted) return { status: "error", code: "lookup-cancelled" };
  if (
    typeof deps.lookupFeishuApproverByEmail !== "function" ||
    typeof deps.commitResolvedApprover !== "function"
  ) {
    return { status: "error", code: "lookup-failed" };
  }
  let result;
  try {
    result = await deps.lookupFeishuApproverByEmail({
      platform: saved.identity.platform,
      appId: saved.identity.appId,
      appSecret: secrets.appSecret,
      email,
      signal: input.signal,
    });
  } catch {
    return { status: "error", code: "lookup-failed" };
  }
  if (input.signal.aborted) return { status: "error", code: "lookup-cancelled" };
  if (!result || result.status !== "ok") {
    const allowedCodes = new Set(["missing-contact-scope", "approver-not-found", "lookup-failed"]);
    return {
      status: "error",
      code: allowedCodes.has(result && result.code) ? result.code : "lookup-failed",
    };
  }
  const approverId = typeof result.approverId === "string" ? result.approverId.trim() : "";
  if (!approverId) return { status: "error", code: "lookup-failed" };
  let committed;
  try {
    committed = await deps.commitResolvedApprover({
      signal: input.signal,
      approverId,
      platform: saved.identity.platform,
      appId: saved.identity.appId,
      secretsRevision,
    });
  } catch {
    return { status: "error", code: "lookup-failed" };
  }
  return feishuLookupResult(committed);
}

function feishuApprovalCommitResolvedApprover(payload, deps = {}) {
  const input = payload && typeof payload === "object" ? payload : {};
  const signal = input.signal;
  const approverId = typeof input.approverId === "string" ? input.approverId.trim() : "";
  const platform = typeof input.platform === "string" ? input.platform : "";
  const appId = typeof input.appId === "string" ? input.appId : "";
  if (!isFeishuLookupSignal(signal) || !approverId || approverId.length > 128) {
    return { status: "error", code: "lookup-failed" };
  }
  if (signal.aborted) return { status: "error", code: "lookup-cancelled" };
  const config = normalizeFeishuApproval(deps.snapshot && deps.snapshot.feishuApproval);
  let secrets;
  let secretsRevision;
  try {
    secrets =
      typeof deps.getFeishuApprovalSecrets === "function" ? deps.getFeishuApprovalSecrets() : null;
    secretsRevision =
      typeof deps.getFeishuApprovalSecretsRevision === "function"
        ? deps.getFeishuApprovalSecretsRevision()
        : 0;
  } catch {
    return { status: "error", code: "credentials-read-failed" };
  }
  if (
    (secrets && typeof secrets.then === "function") ||
    (secretsRevision && typeof secretsRevision.then === "function")
  ) {
    return { status: "error", code: "credentials-read-failed" };
  }
  const saved = evaluateFeishuApprovalConfiguration(config, secrets, {
    requireEnabled: false,
    requireApprover: false,
  });
  if (!saved.ok) return { status: "error", code: saved.code };
  if (
    saved.identity.platform !== platform ||
    saved.identity.appId !== appId ||
    secretsRevision !== input.secretsRevision
  ) {
    return { status: "error", code: "lookup-credentials-changed" };
  }
  if (signal.aborted) return { status: "error", code: "lookup-cancelled" };
  return {
    status: "ok",
    commit: {
      feishuApproval: {
        ...saved.config,
        idType: "open_id",
        approverId,
        approverSource: "lookup",
        approverBoundPlatform: saved.identity.platform,
        approverBoundAppId: saved.identity.appId,
      },
    },
  };
}

function feishuApprovalStatus(_payload, deps = {}) {
  if (!deps || typeof deps.getFeishuApprovalStatus !== "function") {
    return {
      status: "error",
      message: "feishuApproval.status requires getFeishuApprovalStatus dep",
    };
  }
  const status = deps.getFeishuApprovalStatus();
  return { status: "ok", state: status || { status: "stopped" } };
}

function feishuApprovalSecretInfo(_payload, deps = {}) {
  if (!deps || typeof deps.getFeishuApprovalSecretInfo !== "function") {
    return {
      status: "error",
      message: "feishuApproval.secretInfo requires getFeishuApprovalSecretInfo dep",
    };
  }
  const info = deps.getFeishuApprovalSecretInfo() || { configured: false };
  return { status: "ok", ...info };
}

async function feishuApprovalSendTest(_payload, deps = {}) {
  if (!deps || typeof deps.sendFeishuApprovalTest !== "function") {
    return { status: "error", message: "feishuApproval.test requires sendFeishuApprovalTest dep" };
  }
  let secrets;
  let secretsRevision;
  try {
    secrets =
      typeof deps.getFeishuApprovalSecrets === "function" ? deps.getFeishuApprovalSecrets() : null;
    secretsRevision =
      typeof deps.getFeishuApprovalSecretsRevision === "function"
        ? deps.getFeishuApprovalSecretsRevision()
        : 0;
  } catch {
    return { status: "error", code: "credentials-read-failed" };
  }
  const evaluated = evaluateFeishuApprovalConfiguration(
    deps.snapshot && deps.snapshot.feishuApproval,
    secrets
  );
  if (!evaluated.ok) return { status: "error", code: evaluated.code };
  const result = await deps.sendFeishuApprovalTest({
    config: evaluated.config,
    secrets,
    secretsRevision,
  });
  // Defensive only, but the renderer shows a code-less `message` verbatim — so
  // it stays brand-neutral like every other user-visible string on this path.
  return result || { status: "error", message: "Remote approval test returned no result" };
}

async function slackNotifySetSecrets(payload, deps = {}) {
  const secrets = payload && typeof payload === "object" ? payload : {};
  if (!deps || typeof deps.writeSlackNotifySecrets !== "function") {
    return {
      status: "error",
      message: "slackNotify.setSecrets requires writeSlackNotifySecrets dep",
    };
  }
  // Pass the writer's result through untouched: it carries the `code` the
  // settings page localizes and the English detail naming the real cause.
  const result = await deps.writeSlackNotifySecrets(secrets);
  if (!result || result.status !== "ok") {
    return (
      result || {
        status: "error",
        code: "write-failed",
        message: "Secrets write returned no result",
      }
    );
  }
  return { status: "ok", secretsStored: true };
}

function slackNotifyStatus(_payload, deps = {}) {
  if (!deps || typeof deps.getSlackNotifyStatus !== "function") {
    return { status: "error", message: "slackNotify.status requires getSlackNotifyStatus dep" };
  }
  const status = deps.getSlackNotifyStatus();
  return { status: "ok", state: status || { enabled: false, configured: false } };
}

function slackNotifySecretInfo(_payload, deps = {}) {
  if (!deps || typeof deps.getSlackNotifySecretInfo !== "function") {
    return {
      status: "error",
      message: "slackNotify.secretInfo requires getSlackNotifySecretInfo dep",
    };
  }
  const info = deps.getSlackNotifySecretInfo() || { configured: false };
  return { status: "ok", ...info };
}

async function slackNotifySendTest(_payload, deps = {}) {
  if (!deps || typeof deps.sendSlackNotifyTest !== "function") {
    return { status: "error", message: "slackNotify.test requires sendSlackNotifyTest dep" };
  }
  const result = await deps.sendSlackNotifyTest();
  return result || { status: "error", message: "Slack notification test returned no result" };
}

async function ntfyNotifySetToken(payload, deps = {}) {
  const token = payload && typeof payload.token === "string" ? payload.token : "";
  if (!deps || typeof deps.writeNtfyNotifyToken !== "function") {
    return { status: "error", message: "ntfyNotify.setToken requires writeNtfyNotifyToken dep" };
  }
  const result = await deps.writeNtfyNotifyToken(token);
  if (!result || result.status !== "ok") {
    return (
      result || { status: "error", code: "write-failed", message: "Token write returned no result" }
    );
  }
  return { status: "ok", configured: !!result.configured, masked: result.masked || "" };
}

function ntfyNotifyStatus(_payload, deps = {}) {
  if (!deps || typeof deps.getNtfyNotifyStatus !== "function") {
    return { status: "error", message: "ntfyNotify.status requires getNtfyNotifyStatus dep" };
  }
  const status = deps.getNtfyNotifyStatus();
  return { status: "ok", state: status || { enabled: false, ready: false } };
}

function ntfyNotifyTokenInfo(_payload, deps = {}) {
  if (!deps || typeof deps.getNtfyNotifyTokenInfo !== "function") {
    return { status: "error", message: "ntfyNotify.tokenInfo requires getNtfyNotifyTokenInfo dep" };
  }
  const info = deps.getNtfyNotifyTokenInfo() || { configured: false, masked: "" };
  return { status: "ok", ...info };
}

async function ntfyNotifySendTest(_payload, deps = {}) {
  if (!deps || typeof deps.sendNtfyNotifyTest !== "function") {
    return { status: "error", message: "ntfyNotify.test requires sendNtfyNotifyTest dep" };
  }
  const result = await deps.sendNtfyNotifyTest();
  return result || { status: "error", message: "ntfy notification test returned no result" };
}

telegramApprovalSetToken.lockKey = "tgApproval";
telegramApprovalSendTest.lockKey = "tgApproval";
feishuApprovalSetSecrets.lockKey = "feishuApproval";
feishuApprovalSaveManualApprover.lockKey = "feishuApproval";
feishuApprovalCommitResolvedApprover.lockKey = "feishuApproval";
feishuApprovalUpdateConfig.lockKey = "feishuApproval";
feishuApprovalSendTest.lockKey = "feishuApproval";
slackNotifySetSecrets.lockKey = "slackNotify";
slackNotifySendTest.lockKey = "slackNotify";
ntfyNotifySetToken.lockKey = "ntfyNotify";
ntfyNotifySendTest.lockKey = "ntfyNotify";

module.exports = {
  TELEGRAM_MIGRATION_RENDERER_EVENTS,
  telegramApprovalSetToken,
  telegramApprovalStatus,
  telegramApprovalTokenInfo,
  telegramApprovalSendTest,
  telegramMigrationSnapshot,
  telegramMigrationDispatch,
  saveFeishuApproverByEmail,
  feishuApprovalSetSecrets,
  feishuApprovalSaveManualApprover,
  feishuApprovalUpdateConfig,
  feishuApprovalCommitResolvedApprover,
  feishuApprovalStatus,
  feishuApprovalSecretInfo,
  feishuApprovalSendTest,
  slackNotifySetSecrets,
  slackNotifyStatus,
  slackNotifySecretInfo,
  slackNotifySendTest,
  ntfyNotifySetToken,
  ntfyNotifyStatus,
  ntfyNotifyTokenInfo,
  ntfyNotifySendTest,
};
