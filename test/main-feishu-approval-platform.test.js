"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");
const { classifyFeishuSdkError } = require("../src/feishu-approval-client");
const feishuApprovalSettings = require("../src/feishu-approval-settings");
const { createFeishuApprovalMain } = require("../src/feishu-approval-main");
const { settleDrainWithin } = require("../src/channel-runtime-helpers");
const { createSettingsController } = require("../src/settings-controller");
const { commandRegistry, saveFeishuApproverByEmail } = require("../src/settings-actions");

const MAIN_SOURCE = fs.readFileSync(path.resolve(__dirname, "..", "src", "main.js"), "utf8");
const FEISHU_MAIN_SOURCE = fs.readFileSync(
  path.resolve(__dirname, "..", "src", "feishu-approval-main.js"),
  "utf8"
);

function createDeferred() {
  const deferred = {};
  deferred.promise = new Promise((resolve, reject) => {
    deferred.resolve = resolve;
    deferred.reject = reject;
  });
  return deferred;
}

const SENTINELS = Object.freeze([
  "cli_sensitive_app_id",
  "sensitive_app_secret_123",
  "secret-review@example.com",
  "synthetic_tenant_token_abc",
  "Bearer synthetic_authorization_token_456",
]);

function createSentinelSdkError() {
  const error = new Error(`SDK rejected ${SENTINELS.join(" ")}`);
  error.code = "ECONNRESET";
  error.response = {
    status: 403,
    data: {
      code: 1000040351,
      email: SENTINELS[2],
      token: SENTINELS[3],
      body: { appSecret: SENTINELS[1] },
    },
    headers: { authorization: SENTINELS[4] },
    config: {
      url: `https://open.feishu.cn/open-apis/contact/v3/users/batch_get_id?email=${SENTINELS[2]}`,
      params: { email: SENTINELS[2] },
      data: { appId: SENTINELS[0], appSecret: SENTINELS[1] },
      headers: { Authorization: SENTINELS[4], "X-Tenant-Token": SENTINELS[3] },
    },
  };
  error.config = error.response.config;
  error.nested = { original: error.response, secret: SENTINELS[1] };
  error.cyclic = error;
  return error;
}

function assertNoSentinels(value, label) {
  const rendered = util.inspect(value, { depth: 12, showHidden: true });
  for (const sentinel of SENTINELS) {
    assert.ok(!rendered.includes(sentinel), `${label} must not contain ${sentinel}`);
  }
}

function assertAllowlistedSdkMetadata(meta, expectedStage) {
  const allowed = new Set(["code", "stage", "httpStatus", "businessCode", "networkCode"]);
  for (const key of Object.keys(meta || {})) {
    assert.ok(allowed.has(key), `unexpected SDK metadata field: ${key}`);
  }
  assert.equal(meta.stage, expectedStage);
  assert.equal(meta.code, "wrong-platform");
  assert.equal(meta.httpStatus, 403);
  assert.equal(meta.businessCode, 1000040351);
  assert.equal(meta.networkCode, "ECONNRESET");
  assertNoSentinels(meta, `${expectedStage} classification`);
}

const PATHS = { secretsEnvFilePath: "/tmp/feishu-approval.env" };
const SECRETS = {
  credentialPlatform: "feishu",
  appId: "cli_1",
  appSecret: "s",
  verificationToken: "",
  encryptKey: "",
};
const CONFIG = {
  enabled: true,
  platform: "feishu",
  idType: "open_id",
  approverId: "ou_1",
  approverSource: "lookup",
  approverBoundPlatform: "feishu",
  approverBoundAppId: "cli_1",
  connectionTimeoutSeconds: 15,
};

function makeFakeSettings(overrides = {}) {
  return {
    ...feishuApprovalSettings,
    defaultSecretsEnvFilePath: () => PATHS.secretsEnvFilePath,
    readSecretsEnvFile: () => ({ ...SECRETS }),
    ...overrides,
  };
}

function makeFeishuMain(overrides = {}) {
  const config = overrides.config !== undefined ? overrides.config : CONFIG;
  const secrets = overrides.secrets !== undefined ? overrides.secrets : SECRETS;
  let lang = overrides.lang || "en";
  return createFeishuApprovalMain({
    settingsController: overrides.settingsController || {
      get: (key) => {
        if (key === "feishuApproval") return config;
        if (key === "lang") return lang;
        return null;
      },
    },
    getUserDataDir: () => "/tmp",
    getLang: overrides.getLang || (() => lang),
    translate: overrides.translate || ((key) => key),
    permLog: overrides.permLog || (() => {}),
    onLog: overrides.onLog,
    broadcastSettingsWindow: overrides.broadcastSettingsWindow || (() => {}),
    getSessionAutomationCoordinator: overrides.getSessionAutomationCoordinator || (() => null),
    isQuitting: overrides.isQuitting || (() => false),
    getSettingsIpcRuntime: overrides.getSettingsIpcRuntime || (() => null),
    getRemoteSshRuntime: overrides.getRemoteSshRuntime || (() => null),
    settleDrainWithin: overrides.settleDrainWithin,
    setTimeout: overrides.setTimeout,
    clearTimeout: overrides.clearTimeout,
    AbortController: overrides.AbortController,
    fs: overrides.fs || {},
    path: overrides.path || path,
    platform: overrides.platform !== undefined ? overrides.platform : "test",
    FeishuApprovalClient: overrides.FeishuApprovalClient,
    classifyFeishuSdkError: overrides.classifyFeishuSdkError || classifyFeishuSdkError,
    feishuApprovalSettings:
      overrides.feishuApprovalSettings ||
      makeFakeSettings({
        readSecretsEnvFile: () => ({ ...secrets }),
      }),
    feishuApprovalMigrationNudge: overrides.feishuApprovalMigrationNudge || null,
    initialSecretsRevision: overrides.initialSecretsRevision,
    logError: overrides.logError || (() => {}),
    logWarn: overrides.logWarn || (() => {}),
  });
}

function createFeishuApprovalTestHarness({ requestApproval, captureLogs = false }) {
  const clearedTimers = [];
  const logs = [];
  let timerCallback = null;
  let timerDelay = null;
  let timerHandle = 0;

  class FakeClient {
    async start() {
      return true;
    }
    isEnabled() {
      return true;
    }
    requestApproval(card, options) {
      return requestApproval(card, options);
    }
  }

  const feishuMain = makeFeishuMain({
    FeishuApprovalClient: FakeClient,
    setTimeout: (fn, ms) => {
      timerCallback = fn;
      timerDelay = ms;
      timerHandle += 1;
      return timerHandle;
    },
    clearTimeout: (id) => clearedTimers.push(id),
    onLog: captureLogs ? (level, message, meta) => logs.push({ level, message, meta }) : undefined,
  });

  return {
    sendFeishuApprovalTest: (persisted) => feishuMain.sendFeishuApprovalTest(persisted),
    clearedTimers,
    logs,
    timer: {
      get callback() {
        return timerCallback;
      },
      get delay() {
        return timerDelay;
      },
    },
  };
}

describe("main Feishu/Lark approval platform wiring", () => {
  it("main.js delegates Feishu approval runtime to createFeishuApprovalMain", () => {
    assert.match(MAIN_SOURCE, /require\("\.\/feishu-approval-main"\)/);
    assert.match(MAIN_SOURCE, /const feishuApprovalMain = createFeishuApprovalMain\(\{/);
  });

  it("changes the config signature when the platform changes", () => {
    const feishuMain = makeFeishuMain({ initialSecretsRevision: 0 });
    const feishu = feishuMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS);
    const lark = feishuMain.buildFeishuApprovalSignature(
      { ...CONFIG, platform: "lark" },
      PATHS,
      SECRETS
    );

    // The signature is what startFeishuApprovalClient compares to decide
    // between "reuse the live client" and "tear it down and rebuild". If the
    // platform were missing from it, switching to Lark would keep the old WS
    // connected to Feishu and reuse the Feishu REST client + token cache.
    assert.notEqual(feishu, lark, "platform must be part of the signature");
    assert.match(feishu, /"platform":"feishu"/);
    assert.match(lark, /"platform":"lark"/);
  });

  it("keeps the signature stable when nothing changes", () => {
    const feishuMain = makeFeishuMain({ initialSecretsRevision: 0 });
    assert.equal(
      feishuMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS),
      feishuMain.buildFeishuApprovalSignature({ ...CONFIG }, PATHS, SECRETS),
      "an unchanged config must not trigger a pointless reconnect"
    );
    // Sanity: fields that do matter still move it.
    for (const patch of [
      { enabled: false },
      { idType: "user_id" },
      { approverId: "ou_2" },
      { connectionTimeoutSeconds: 30 },
    ]) {
      assert.notEqual(
        feishuMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS),
        feishuMain.buildFeishuApprovalSignature({ ...CONFIG, ...patch }, PATHS, SECRETS),
        `${JSON.stringify(patch)} should change the signature`
      );
    }
  });

  it("binds runtime and route signatures to credential and approver provenance without Secrets", () => {
    const feishuMain = makeFeishuMain({ initialSecretsRevision: 4 });
    const secretSentinels = {
      ...SECRETS,
      appSecret: "runtime-signature-secret-sentinel",
      verificationToken: "runtime-signature-token-sentinel",
      encryptKey: "runtime-signature-encrypt-sentinel",
    };
    const runtime = feishuMain.buildFeishuApprovalSignature(CONFIG, PATHS, secretSentinels);
    const route = feishuMain.buildFeishuSessionAutomationRouteSignature(CONFIG, secretSentinels, 4);

    for (const signature of [runtime, route]) {
      assert.match(signature, /"credentialPlatform":"feishu"/);
      assert.match(signature, /"approverSource":"lookup"/);
      assert.match(signature, /"approverBoundPlatform":"feishu"/);
      assert.match(signature, /"approverBoundAppId":"cli_1"/);
      assert.doesNotMatch(signature, /runtime-signature-(?:secret|token|encrypt)-sentinel/);
    }
    for (const patch of [
      { approverSource: "manual" },
      { approverBoundPlatform: "lark" },
      { approverBoundAppId: "cli_other" },
    ]) {
      assert.notEqual(
        feishuMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS),
        feishuMain.buildFeishuApprovalSignature({ ...CONFIG, ...patch }, PATHS, SECRETS)
      );
      assert.notEqual(
        feishuMain.buildFeishuSessionAutomationRouteSignature(CONFIG, SECRETS, 4),
        feishuMain.buildFeishuSessionAutomationRouteSignature({ ...CONFIG, ...patch }, SECRETS, 4)
      );
    }
    assert.notEqual(
      feishuMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS),
      feishuMain.buildFeishuApprovalSignature(CONFIG, PATHS, {
        ...SECRETS,
        credentialPlatform: "lark",
      })
    );
  });

  it("Secret-only rotation rebuilds runtime without invalidating the bound approver", () => {
    const beforeMain = makeFeishuMain({ initialSecretsRevision: 8 });
    const afterMain = makeFeishuMain({ initialSecretsRevision: 9 });
    const before = beforeMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS);
    const rotatedSecrets = { ...SECRETS, appSecret: "rotated-secret" };
    const after = afterMain.buildFeishuApprovalSignature(CONFIG, PATHS, rotatedSecrets);

    assert.notEqual(before, after);
    assert.equal(feishuApprovalSettings.readiness(CONFIG, SECRETS).ready, true);
    assert.equal(feishuApprovalSettings.readiness(CONFIG, rotatedSecrets).ready, true);
  });

  it("failed credential persistence preserves the current route and session automation state", async () => {
    const events = [];
    const failure = Object.freeze({ status: "error", code: "write-failed" });
    const prospectiveSecrets = { credentialPlatform: "feishu", appId: "cli_2" };
    const routeState = {
      current: true,
      pendingCandidates: ["candidate-current"],
      activeGrants: ["grant-current"],
      cardWork: ["card-current"],
    };
    let activeClient = null;
    class FakeClient {
      constructor() {
        activeClient = this;
      }
      async start() {
        return true;
      }
      markSessionAutomationRouteStale() {
        events.push("route-stale");
        routeState.current = false;
      }
      markSessionAutomationRouteCurrent() {
        events.push("route-current");
        routeState.current = true;
      }
    }
    const feishuMain = makeFeishuMain({
      initialSecretsRevision: 11,
      FeishuApprovalClient: FakeClient,
      feishuApprovalSettings: makeFakeSettings({
        writeSecretsEnvFile: ({ secrets }) => {
          events.push("write");
          assert.strictEqual(secrets, prospectiveSecrets);
          return failure;
        },
      }),
      getSessionAutomationCoordinator: () => ({
        onRemoteClientRouteChange(receivedClient) {
          events.push("coordinator-route-change");
          assert.strictEqual(receivedClient, activeClient);
          routeState.pendingCandidates.length = 0;
          routeState.activeGrants.length = 0;
          routeState.cardWork.length = 0;
        },
      }),
    });

    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    const result = feishuMain.writeFeishuApprovalSecrets(prospectiveSecrets);

    assert.strictEqual(result, failure, "the writer result must be returned unchanged");
    assert.deepEqual(events, ["write"]);
    assert.equal(feishuMain.getFeishuApprovalSecretsRevision(), 11);
    assert.deepEqual(routeState, {
      current: true,
      pendingCandidates: ["candidate-current"],
      activeGrants: ["grant-current"],
      cardWork: ["card-current"],
    });
  });

  it("successful credential persistence writes before invalidating the prospective route and syncing once", async () => {
    const events = [];
    const success = Object.freeze({ status: "ok" });
    const prospectiveSecrets = { ...SECRETS, appId: "cli_2" };
    let storedSecrets = { ...SECRETS };
    let firstClient = null;
    let clientCount = 0;
    class FakeClient {
      constructor() {
        clientCount += 1;
        this.routeCurrent = true;
        this.cardWork = { pending: true };
        if (clientCount === 1) firstClient = this;
      }
      async start() {
        if (clientCount > 1) events.push("sync-start");
        return true;
      }
      markSessionAutomationRouteStale() {
        events.push("route-stale");
        this.routeCurrent = false;
      }
    }
    const feishuMain = makeFeishuMain({
      initialSecretsRevision: 20,
      FeishuApprovalClient: FakeClient,
      feishuApprovalSettings: makeFakeSettings({
        readSecretsEnvFile: () => ({ ...storedSecrets }),
        writeSecretsEnvFile: ({ secrets }) => {
          events.push("write");
          assert.strictEqual(secrets, prospectiveSecrets);
          storedSecrets = { ...secrets };
          return success;
        },
      }),
      getSessionAutomationCoordinator: () => ({
        onRemoteClientRouteChange(receivedClient) {
          events.push("coordinator-route-change");
          assert.strictEqual(receivedClient, firstClient);
          assert.deepEqual(receivedClient.cardWork, { pending: true });
        },
      }),
      feishuApprovalMigrationNudge: {
        sync(options) {
          assert.strictEqual(options && options.allowNotify, false);
          events.push("migration-nudge-sync");
        },
      },
    });

    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    const result = feishuMain.writeFeishuApprovalSecrets(prospectiveSecrets);

    assert.strictEqual(result, success);
    assert.deepEqual(events, [
      "write",
      "route-stale",
      "coordinator-route-change",
      "migration-nudge-sync",
    ]);
    assert.equal(feishuMain.getFeishuApprovalSecretsRevision(), 21);
    assert.equal(firstClient.routeCurrent, false);
  });

  it("status, start, sync, and Test all fail closed on the same saved identity mismatch", async () => {
    const mismatchedSecrets = { ...SECRETS, credentialPlatform: "lark" };
    let constructed = 0;
    let cards = 0;
    class ForbiddenClient {
      constructor() {
        constructed += 1;
      }
      async requestApproval() {
        cards += 1;
        return "allow";
      }
    }
    const feishuMain = makeFeishuMain({
      secrets: mismatchedSecrets,
      FeishuApprovalClient: ForbiddenClient,
    });

    const status = feishuMain.getFeishuApprovalStatus();
    assert.equal(status.configured, false);
    assert.equal(status.reason, "credential-platform-mismatch");

    assert.equal(await feishuMain.startFeishuApprovalClient(), false);
    assert.equal(constructed, 0);

    assert.equal(await feishuMain.syncFeishuApproval("test"), false);
    assert.equal(constructed, 0);

    const result = await feishuMain.sendFeishuApprovalTest();
    assert.equal(result.status, "error");
    assert.equal(result.code, "credential-platform-mismatch");
    assert.equal(constructed, 0);
    assert.equal(cards, 0);
  });

  it("exposes independent credential and setup readiness from the shared evaluator", () => {
    const disabled = makeFeishuMain({
      config: { ...CONFIG, enabled: false },
    }).getFeishuApprovalStatus();
    assert.equal(disabled.credentialReady, true);
    assert.equal(disabled.credentialReason, "");
    assert.equal(disabled.configurationReady, true);
    assert.equal(disabled.setupReason, "");
    assert.equal(disabled.configured, false);
    assert.equal(disabled.reason, "disabled");

    const legacy = { ...CONFIG };
    delete legacy.approverSource;
    delete legacy.approverBoundPlatform;
    delete legacy.approverBoundAppId;
    const legacyStatus = makeFeishuMain({ config: legacy }).getFeishuApprovalStatus();
    assert.equal(legacyStatus.credentialReady, true);
    assert.equal(legacyStatus.configurationReady, false);
    assert.equal(legacyStatus.setupReason, "approver-provenance-unknown");

    const appMismatchStatus = makeFeishuMain({
      config: { ...CONFIG, approverBoundAppId: "cli_other" },
    }).getFeishuApprovalStatus();
    assert.equal(appMismatchStatus.configurationReady, false);
    assert.equal(appMismatchStatus.setupReason, "approver-app-mismatch");
  });

  it("legacy approver provenance constructs no runtime client and sends no Test card", async () => {
    const legacy = { ...CONFIG };
    delete legacy.approverSource;
    delete legacy.approverBoundPlatform;
    delete legacy.approverBoundAppId;
    const ready = feishuApprovalSettings.readiness(legacy, SECRETS);
    assert.equal(ready.ready, false);
    assert.equal(ready.reason, "approver-provenance-unknown");

    let constructed = 0;
    class ForbiddenClient {
      constructor() {
        constructed += 1;
      }
    }
    const feishuMain = makeFeishuMain({
      config: legacy,
      FeishuApprovalClient: ForbiddenClient,
    });
    assert.equal(await feishuMain.startFeishuApprovalClient(), false);
    assert.equal(constructed, 0);
  });

  it("route provenance changes still invalidate old work while exact routes hand card work off", async () => {
    const cardWork = { retained: true };
    const constructedOptionsList = [];
    const routeChanges = [];
    let currentConfig = { ...CONFIG, connectionTimeoutSeconds: 15 };

    class FakeClient {
      constructor(options) {
        constructedOptionsList.push(options);
        this.sessionAutomationCardWork = options.sessionAutomationCardWork || cardWork;
      }
      async start() {
        return true;
      }
      markSessionAutomationRouteStale() {
        routeChanges.push("stale");
      }
    }

    const feishuMain = makeFeishuMain({
      settingsController: {
        get: (key) => (key === "feishuApproval" ? currentConfig : "en"),
      },
      FeishuApprovalClient: FakeClient,
      getSessionAutomationCoordinator: () => ({
        onRemoteClientRouteChange: () => routeChanges.push("coordinator"),
      }),
    });

    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    // Changing connectionTimeoutSeconds changes the runtime signature without
    // changing the route signature, so card work must be handed off cleanly.
    currentConfig = { ...CONFIG, connectionTimeoutSeconds: 30 };
    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    assert.deepEqual(routeChanges, []);
    assert.equal(constructedOptionsList.length, 2);
    assert.equal(constructedOptionsList[1].sessionAutomationCardWork, cardWork);
  });

  it("does not put the language in the signature", () => {
    // Cards read the language dynamically through getLang. Putting lang in the
    // signature would drop and rebuild the long connection on every language
    // switch.
    const enMain = makeFeishuMain({ lang: "en" });
    const zhMain = makeFeishuMain({ lang: "zh" });
    assert.equal(
      enMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS),
      zhMain.buildFeishuApprovalSignature(CONFIG, PATHS, SECRETS),
      "lang must not be part of the Feishu approval signature"
    );
  });

  it("constructs the approval client with the configured platform and a dynamic language source", async () => {
    let currentLang = "en";
    let constructedOptions = null;
    class FakeClient {
      constructor(options) {
        constructedOptions = options;
      }
      async start() {
        return true;
      }
    }
    const feishuMain = makeFeishuMain({
      config: { ...CONFIG, platform: "lark", approverBoundPlatform: "lark" },
      secrets: { ...SECRETS, credentialPlatform: "lark" },
      getLang: () => currentLang,
      FeishuApprovalClient: FakeClient,
    });
    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    assert.equal(constructedOptions.platform, "lark");
    assert.equal(constructedOptions.getLang(), "en");
    currentLang = "zh";
    assert.equal(constructedOptions.getLang(), "zh");
  });

  it("reports the resolved platform in the status snapshot", () => {
    const feishuStatus = makeFeishuMain({
      config: { ...CONFIG, platform: "feishu" },
    }).getFeishuApprovalStatus();
    const larkStatus = makeFeishuMain({
      config: { ...CONFIG, platform: "lark" },
    }).getFeishuApprovalStatus();
    assert.equal(feishuStatus.platform, "feishu");
    assert.equal(larkStatus.platform, "lark");
  });

  it("localizes the settings test card instead of hardcoding English", async () => {
    let receivedCard = null;
    class FakeClient {
      async start() {
        return true;
      }
      isEnabled() {
        return true;
      }
      async requestApproval(card) {
        receivedCard = card;
        return "allow";
      }
    }
    const feishuMain = makeFeishuMain({
      FeishuApprovalClient: FakeClient,
      translate: (key) => `i18n:${key}`,
    });
    const result = await feishuMain.sendFeishuApprovalTest();
    assert.equal(result.status, "ok");
    assert.deepEqual(receivedCard, {
      title: "i18n:feishuCardTestTitle",
      detail: "i18n:feishuCardTestDetail",
    });
  });

  it("keeps user-visible runtime fallbacks brand-neutral", () => {
    const feishuMain = makeFeishuMain();
    for (const reason of ["disabled", "missing-secret", "invalid-config", "not-running", ""]) {
      const msg = feishuMain.feishuApprovalUnavailableMessage({ reason });
      assert.ok(
        !/feishu|lark/i.test(msg),
        `unavailable-message fallback must not name a brand: ${msg}`
      );
    }
  });

  it("main approval restart failure logs only allowlisted SDK metadata", async () => {
    const error = createSentinelSdkError();
    const logs = [];
    let starts = 0;
    class FakeClient {
      async start() {
        starts += 1;
        if (starts === 2) throw error;
        return true;
      }
    }
    const feishuMain = makeFeishuMain({
      FeishuApprovalClient: FakeClient,
      onLog: (level, message, meta) => logs.push({ level, message, meta }),
    });

    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    logs.length = 0;
    assert.equal(await feishuMain.startFeishuApprovalClient(), false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "warn");
    assert.equal(logs[0].message, "start failed");
    assertAllowlistedSdkMetadata(logs[0].meta, "runtime-start");
    assertNoSentinels(logs, "restart log");
  });

  it("new approval client startup failure logs only allowlisted SDK metadata", async () => {
    const error = createSentinelSdkError();
    const cardWork = { pending: new Map() };
    const logs = [];
    let constructedCount = 0;
    let secondOptions = null;
    let currentConfig = { ...CONFIG, connectionTimeoutSeconds: 15 };

    class FakeFeishuApprovalClient {
      constructor(options) {
        constructedCount += 1;
        this.sessionAutomationCardWork = options.sessionAutomationCardWork || cardWork;
        if (constructedCount === 2) secondOptions = options;
      }
      async start() {
        if (constructedCount === 2) throw error;
        return true;
      }
    }

    const feishuMain = makeFeishuMain({
      settingsController: {
        get: (key) => (key === "feishuApproval" ? currentConfig : "en"),
      },
      FeishuApprovalClient: FakeFeishuApprovalClient,
      onLog: (level, message, meta) => logs.push({ level, message, meta }),
    });

    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    logs.length = 0;
    currentConfig = { ...CONFIG, connectionTimeoutSeconds: 30 };
    assert.equal(await feishuMain.startFeishuApprovalClient(), false);
    assert.equal(secondOptions.sessionAutomationCardWork, cardWork);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].message, "start failed");
    assertAllowlistedSdkMetadata(logs[0].meta, "runtime-start");
    assertNoSentinels(logs, "new-client startup log");
  });

  it("main approval shutdown failure logs only allowlisted SDK metadata", async () => {
    const error = createSentinelSdkError();
    const logs = [];
    const routeChanges = [];
    class FakeClient {
      async start() {
        return true;
      }
      markSessionAutomationRouteStale() {
        routeChanges.push("stale");
      }
      close() {
        throw error;
      }
    }
    const feishuMain = makeFeishuMain({
      FeishuApprovalClient: FakeClient,
      onLog: (level, message, meta) => logs.push({ level, message, meta }),
    });

    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    logs.length = 0;
    feishuMain.stopFeishuApprovalClient();

    assert.equal(feishuMain.getFeishuApprovalClient(), null);
    assert.deepEqual(routeChanges, ["stale"]);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].message, "stop failed");
    assertAllowlistedSdkMetadata(logs[0].meta, "runtime-stop");
    assertNoSentinels(logs, "shutdown log");
  });

  it("main approval shutdown returns the client close drain", async () => {
    const closeDrain = createDeferred();
    class FakeClient {
      async start() {
        return true;
      }
      close() {
        return closeDrain.promise;
      }
    }
    const feishuMain = makeFeishuMain({ FeishuApprovalClient: FakeClient });
    assert.equal(await feishuMain.startFeishuApprovalClient(), true);

    const result = feishuMain.stopFeishuApprovalClient();
    assert.equal(result, closeDrain.promise);
    closeDrain.resolve();
    await result;
  });

  it("app quit drain waits for both Remote SSH and Feishu card shutdown", async () => {
    const remoteDrain = createDeferred();
    const feishuDrain = createDeferred();
    const calls = [];
    class FakeClient {
      async start() {
        return true;
      }
      close() {
        calls.push(["feishu"]);
        return feishuDrain.promise;
      }
    }
    const feishuMain = makeFeishuMain({
      FeishuApprovalClient: FakeClient,
      getSettingsIpcRuntime: () => ({
        dispose: () => calls.push(["settings-ipc"]),
      }),
      getRemoteSshRuntime: () => ({
        shutdown: ({ timeoutMs }) => {
          calls.push(["remote", timeoutMs]);
          return remoteDrain.promise;
        },
      }),
      settleDrainWithin: (drain, timeoutMs) => {
        calls.push(["feishu-timeout", timeoutMs]);
        return drain;
      },
    });
    assert.equal(await feishuMain.startFeishuApprovalClient(), true);

    const result = feishuMain.drainRemoteSshAndFeishuBeforeQuit();
    let settled = false;
    result.then(() => {
      settled = true;
    });
    assert.deepEqual(calls, [
      ["settings-ipc"],
      ["remote", 5000],
      ["feishu"],
      ["feishu-timeout", 5000],
    ]);

    remoteDrain.resolve();
    await Promise.resolve();
    assert.equal(settled, false, "quit must still wait for the Feishu terminal patch");

    feishuDrain.resolve();
    await result;
    assert.equal(settled, true);
  });

  it("app quit drain retains a client stopped before quit", async () => {
    const priorClientDrain = createDeferred();
    class FakeClient {
      async start() {
        return true;
      }
      close() {
        return priorClientDrain.promise;
      }
    }
    const feishuMain = makeFeishuMain({
      FeishuApprovalClient: FakeClient,
      getSettingsIpcRuntime: () => ({ dispose: () => {} }),
      getRemoteSshRuntime: () => null,
      settleDrainWithin: (drain) => drain,
    });
    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    const priorStopResult = feishuMain.stopFeishuApprovalClient();
    assert.equal(priorStopResult, priorClientDrain.promise);

    const quitDrain = feishuMain.drainRemoteSshAndFeishuBeforeQuit();
    let settled = false;
    quitDrain.then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false, "quit must retain a drain from a previously stopped client");

    priorClientDrain.resolve();
    await quitDrain;
    assert.equal(settled, true);
  });

  it("bounds a hung Feishu quit drain without leaking its timeout after early settlement", async () => {
    let timeoutCallback = null;
    let timeoutDelay = null;
    const cleared = [];
    const timers = {
      setTimeout: (callback, delay) => {
        timeoutCallback = callback;
        timeoutDelay = delay;
        return 17;
      },
      clearTimeout: (handle) => cleared.push(handle),
    };

    let settled = false;
    const hung = settleDrainWithin(new Promise(() => {}), 5000, timers);
    hung.then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(timeoutDelay, 5000);

    timeoutCallback();
    await hung;
    assert.equal(settled, true);
    assert.deepEqual(cleared, [17]);

    const completed = createDeferred();
    const early = settleDrainWithin(completed.promise, 5000, timers);
    completed.resolve();
    await early;
    assert.deepEqual(cleared, [17, 17]);
  });

  it("main retains the Settings IPC runtime and refuses Feishu sync after quit starts", async () => {
    assert.match(MAIN_SOURCE, /const settingsIpcRuntime = registerSettingsIpc\(\{/);
    const calls = [];
    class FakeClient {
      async start() {
        calls.push("start");
        return true;
      }
      close() {
        calls.push("stop");
      }
    }
    let quitting = false;
    const feishuMain = makeFeishuMain({
      FeishuApprovalClient: FakeClient,
      isQuitting: () => quitting,
    });
    assert.equal(await feishuMain.startFeishuApprovalClient(), true);
    calls.length = 0;

    quitting = true;
    assert.equal(await feishuMain.syncFeishuApproval("settings"), false);
    assert.deepEqual(calls, ["stop"]);
  });

  it("settings approval test never returns a raw SDK error message", async () => {
    const error = createSentinelSdkError();
    const logs = [];
    class FakeClient {
      async start() {
        return true;
      }
      isEnabled() {
        return true;
      }
      async requestApproval() {
        throw error;
      }
    }
    const feishuMain = makeFeishuMain({
      FeishuApprovalClient: FakeClient,
      onLog: (level, message, meta) => logs.push({ level, message, meta }),
    });

    const result = await feishuMain.sendFeishuApprovalTest();

    assert.equal(result.status, "error");
    assert.equal(result.code, "card-send-failed");
    assert.deepEqual(Object.keys(result).sort(), ["code", "status"]);
    assertNoSentinels(result, "Settings test result");
    const testCardLogs = logs.filter((entry) => entry.message === "test card send failed");
    assert.equal(testCardLogs.length, 1);
    assertAllowlistedSdkMetadata(testCardLogs[0].meta, "send-card");
    assertNoSentinels(logs, "test-card application log");
  });

  it("lookup pending and direct Test use one coherent persisted snapshot", async () => {
    const persistedConfig = {
      enabled: true,
      platform: "lark",
      idType: "open_id",
      approverId: "ou_persisted",
      approverSource: "lookup",
      approverBoundPlatform: "lark",
      approverBoundAppId: "cli_persisted",
      connectionTimeoutSeconds: 15,
    };
    const persistedSecrets = {
      credentialPlatform: "lark",
      appId: "cli_persisted",
      appSecret: "persisted-secret-sentinel",
    };
    const lookupStarted = createDeferred();
    const releaseLookup = createDeferred();
    const persistedWrites = [];
    const testInputs = [];
    let controller;
    controller = createSettingsController({
      prefsPath: "in-memory-settings",
      prefs: {
        load: () => ({ snapshot: { feishuApproval: persistedConfig }, locked: false }),
        save: (_path, snapshot) => persistedWrites.push(snapshot),
      },
      commands: commandRegistry,
      injectedDeps: {
        getFeishuApprovalSecrets: () => ({ ...persistedSecrets }),
        getFeishuApprovalSecretsRevision: () => 23,
        sendFeishuApprovalTest: async (persisted) => {
          testInputs.push(persisted);
          return { status: "ok" };
        },
      },
    });
    const signal = new AbortController().signal;
    const lookup = saveFeishuApproverByEmail(
      {
        email: "persisted@example.com",
        signal,
      },
      {
        getFeishuApprovalPrefs: () => controller.get("feishuApproval"),
        getFeishuApprovalSecrets: () => ({ ...persistedSecrets }),
        getFeishuApprovalSecretsRevision: () => 23,
        lookupFeishuApproverByEmail: async () => {
          lookupStarted.resolve();
          await releaseLookup.promise;
          return { status: "ok", approverId: "ou_pending_lookup" };
        },
        commitResolvedApprover: (payload) =>
          controller.applyCommand("feishuApproval.commitResolvedApprover", payload),
      }
    );

    await lookupStarted.promise;
    const testResult = await controller.applyCommand("feishuApproval.test");
    assert.equal(testResult.status, "ok");
    assert.equal(persistedWrites.length, 0);
    assert.deepStrictEqual(testInputs, [
      {
        config: persistedConfig,
        secrets: persistedSecrets,
        secretsRevision: 23,
      },
    ]);
    assert.equal(controller.get("feishuApproval").approverId, "ou_persisted");

    releaseLookup.resolve();
    assert.deepStrictEqual(await lookup, { status: "ok" });
    assert.equal(controller.get("feishuApproval").approverId, "ou_pending_lookup");
    assert.equal(persistedWrites.length, 1);
    assert.doesNotMatch(
      JSON.stringify(await lookup),
      /persisted-secret-sentinel|ou_pending_lookup/
    );
  });

  it("60-second Settings test timer aborts with no-decision outcome", async () => {
    let capturedOptions = null;
    const harness = createFeishuApprovalTestHarness({
      requestApproval: async (_card, options) => {
        capturedOptions = options;
        return new Promise((resolve) => {
          const settleAbort = () => resolve(null);
          if (options.signal.aborted) {
            settleAbort();
            return;
          }
          options.signal.addEventListener("abort", settleAbort, { once: true });
        });
      },
      captureLogs: true,
    });

    const pending = harness.sendFeishuApprovalTest();
    for (let i = 0; i < 20 && !harness.timer.callback; i += 1) {
      await Promise.resolve();
    }
    assert.equal(harness.timer.delay, 60 * 1000);
    assert.equal(typeof harness.timer.callback, "function");
    assert.ok(capturedOptions);
    assert.equal(capturedOptions.signal.aborted, false);
    assert.equal(
      capturedOptions.abortOutcome && capturedOptions.abortOutcome.decision,
      "no-decision"
    );
    assert.deepStrictEqual(Object.assign({}, capturedOptions.abortOutcome), {
      decision: "no-decision",
    });

    harness.timer.callback();
    assert.equal(capturedOptions.signal.aborted, true);
    const result = await pending;
    assert.equal(result.status, "error");
    assert.equal(result.code, "no-button-response");
    assert.equal(result.message, "Test card did not receive a button response");
    assert.ok(harness.clearedTimers.includes(1));
    assertNoSentinels(result, "60-second timeout result");
    assertNoSentinels(harness.logs, "60-second timeout logs");
  });

  for (const decision of ["allow", "deny"]) {
    it(`early ${decision} clears the 60-second Settings test timer`, async () => {
      const harness = createFeishuApprovalTestHarness({
        requestApproval: async () => decision,
      });

      const result = await harness.sendFeishuApprovalTest();
      assert.equal(harness.timer.delay, 60 * 1000);
      assert.equal(result.status, "ok");
      assert.equal(result.decision, decision);
      assert.deepEqual(harness.clearedTimers, [1]);
    });
  }

  it("send failure clears the 60-second Settings test timer without raw SDK text", async () => {
    const error = createSentinelSdkError();
    const harness = createFeishuApprovalTestHarness({
      requestApproval: async () => {
        throw error;
      },
      captureLogs: true,
    });

    const result = await harness.sendFeishuApprovalTest();
    assert.equal(harness.timer.delay, 60 * 1000);
    assert.equal(result.status, "error");
    assert.equal(result.code, "card-send-failed");
    assert.deepEqual(Object.keys(result).sort(), ["code", "status"]);
    assert.deepEqual(harness.clearedTimers, [1]);
    assertNoSentinels(result, "send-failure result");
    const testCardLogs = harness.logs.filter((entry) => entry.message === "test card send failed");
    assert.equal(testCardLogs.length, 1);
    assertAllowlistedSdkMetadata(testCardLogs[0].meta, "send-card");
    assertNoSentinels(harness.logs, "send-failure logs");
  });

  it("Feishu main-process runtime block contains no raw error forwarding", () => {
    const extractFromFeishuMain = (name) => {
      let start = FEISHU_MAIN_SOURCE.indexOf(`function ${name}(`);
      assert.notEqual(start, -1, `${name} should exist in feishu-approval-main.js`);
      if (FEISHU_MAIN_SOURCE.slice(Math.max(0, start - 6), start) === "async ") start -= 6;
      const end = FEISHU_MAIN_SOURCE.indexOf("\n  }", start);
      assert.notEqual(end, -1, `${name} should be terminated`);
      return FEISHU_MAIN_SOURCE.slice(start, end + 4);
    };
    const block = [
      extractFromFeishuMain("startFeishuApprovalClient"),
      extractFromFeishuMain("stopFeishuApprovalClient"),
      extractFromFeishuMain("sendFeishuApprovalTest"),
    ].join("\n");
    assert.doesNotMatch(block, /\berr\.message\b/);
    assert.doesNotMatch(block, /\bString\s*\(\s*err\s*\)/);
  });

  it("classifies main runtime stages with allowlisted diagnostics only", () => {
    const error = createSentinelSdkError();
    assertAllowlistedSdkMetadata(classifyFeishuSdkError(error, "runtime-start"), "runtime-start");
    assertAllowlistedSdkMetadata(classifyFeishuSdkError(error, "runtime-stop"), "runtime-stop");

    const unknown = classifyFeishuSdkError(error, `unknown-${SENTINELS[1]}`);
    assertAllowlistedSdkMetadata(unknown, "sdk");
    assertNoSentinels(unknown, "unknown-stage classification");
  });
});
