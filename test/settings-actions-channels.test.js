"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const channelActions = require("../src/settings-actions-channels");
const settingsActions = require("../src/settings-actions");

describe("settings-actions-channels sibling module", () => {
  const EXPECTED_REGISTRY_WIRING = [
    ["telegramApproval.setToken", "telegramApprovalSetToken", "tgApproval"],
    ["telegramApproval.status", "telegramApprovalStatus", undefined],
    ["telegramApproval.tokenInfo", "telegramApprovalTokenInfo", undefined],
    ["telegramApproval.test", "telegramApprovalSendTest", "tgApproval"],
    ["feishuApproval.setSecrets", "feishuApprovalSetSecrets", "feishuApproval"],
    ["feishuApproval.saveManualApprover", "feishuApprovalSaveManualApprover", "feishuApproval"],
    ["feishuApproval.updateConfig", "feishuApprovalUpdateConfig", "feishuApproval"],
    [
      "feishuApproval.commitResolvedApprover",
      "feishuApprovalCommitResolvedApprover",
      "feishuApproval",
    ],
    ["feishuApproval.status", "feishuApprovalStatus", undefined],
    ["feishuApproval.secretInfo", "feishuApprovalSecretInfo", undefined],
    ["feishuApproval.test", "feishuApprovalSendTest", "feishuApproval"],
    ["slackNotify.setSecrets", "slackNotifySetSecrets", "slackNotify"],
    ["slackNotify.status", "slackNotifyStatus", undefined],
    ["slackNotify.secretInfo", "slackNotifySecretInfo", undefined],
    ["slackNotify.test", "slackNotifySendTest", "slackNotify"],
    ["ntfyNotify.setToken", "ntfyNotifySetToken", "ntfyNotify"],
    ["ntfyNotify.status", "ntfyNotifyStatus", undefined],
    ["ntfyNotify.tokenInfo", "ntfyNotifyTokenInfo", undefined],
    ["ntfyNotify.test", "ntfyNotifySendTest", "ntfyNotify"],
    ["telegramMigration.snapshot", "telegramMigrationSnapshot", undefined],
    ["telegramMigration.dispatch", "telegramMigrationDispatch", "tgApproval"],
  ];

  it("exports all channel commands with exact lockKeys and wires commandRegistry", () => {
    for (const [registryKey, exportName, expectedLockKey] of EXPECTED_REGISTRY_WIRING) {
      const fn = channelActions[exportName];
      assert.strictEqual(typeof fn, "function", `missing export ${exportName}`);
      assert.strictEqual(
        fn.lockKey,
        expectedLockKey,
        `${exportName} lockKey must equal ${String(expectedLockKey)}`
      );
      assert.strictEqual(
        settingsActions.commandRegistry[registryKey],
        fn,
        `commandRegistry["${registryKey}"] must reference ${exportName}`
      );
    }
  });

  it("re-exports saveFeishuApproverByEmail from settings-actions.js", () => {
    assert.strictEqual(typeof channelActions.saveFeishuApproverByEmail, "function");
    assert.strictEqual(
      settingsActions.saveFeishuApproverByEmail,
      channelActions.saveFeishuApproverByEmail
    );
  });

  it("rejects missing deps cleanly when invoked directly", async () => {
    const res = await channelActions.ntfyNotifySendTest({}, {});
    assert.strictEqual(res.status, "error");
    const tgRes = channelActions.telegramApprovalStatus({}, {});
    assert.strictEqual(tgRes.status, "error");
  });
});
