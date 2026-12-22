"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createTelegramApprovalMain } = require("../src/telegram-approval-main");

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");

function makeSettingsController(initial = {}) {
  const store = {
    lang: "en",
    tgApproval: {
      enabled: false,
      allowedTgUserId: "123456789",
      targetSessionKey: "telegram:200000001",
      r3DirectSendEnabled: false,
      notifyOnComplete: false,
      completionOutputMode: "off",
    },
    tgMigration: { transport: "native" },
    telegramMigrationLastNotified: "",
    ...initial,
  };
  return {
    store,
    get: (key) => store[key],
    applyUpdate: async (key, value) => {
      store[key] = value;
      return { status: "ok" };
    },
  };
}

test("main.js delegates Telegram approval runtime and subscriptions to createTelegramApprovalMain", () => {
  assert.match(MAIN_SOURCE, /require\("\.\/telegram-approval-main"\)/);
  assert.match(MAIN_SOURCE, /const telegramApprovalMain = createTelegramApprovalMain\(\{/);
  assert.match(
    MAIN_SOURCE,
    /_settingsController\.subscribeKey\("tgApproval",\s*\(value\)\s*=>\s*\{\s*telegramApprovalMain\.onSettingsChanged\(value\);/
  );
});

test("Telegram identity is seeded before controller init can yield", async () => {
  const settingsController = makeSettingsController();
  const events = [];
  let resolveInit;
  const initGate = new Promise((resolve) => {
    resolveInit = resolve;
  });
  const fakeController = {
    getSnapshot: () => ({ state: "NATIVE_ACTIVE", transport: "native" }),
    init: async () => {
      events.push("init-start");
      await initGate;
      events.push("init-end");
    },
    reconcileConfiguration: (opts) => {
      events.push(["reconcile", opts]);
    },
    dispatch: () => {},
  };
  const tgMain = createTelegramApprovalMain({
    settingsController,
    getUserDataDir: () => os.tmpdir(),
    createTelegramFetchTransport: () => ({}),
    createTelegramNativeRunner: () => ({
      syncSessionAutomationRoute: () => {},
      isPolling: () => true,
      resetOffset: () => {},
      getRouteGeneration: () => 1,
    }),
    createTelegramDirectSend: () => ({
      invalidateMappings: (opts) => events.push(["invalidate", opts]),
      createCompletionNotificationContext: () => ({ route: 1 }),
      isCompletionNotificationRouteCurrent: () => true,
      registerCompletionNotification: () => {},
    }),
    createTelegramCompanion: () => ({ onSnapshot: () => {} }),
    createTelegramMigrationController: () => fakeController,
    createTelegramMigrationNudge: () => ({ sync: async () => {} }),
  });

  const initPromise = tgMain.initTelegramMigrationController();
  assert.equal(
    tgMain.getMigrationController(),
    fakeController,
    "controller published before init resolves"
  );
  // Simulate a Settings recipient edit arriving while controller.init() is awaiting.
  const updatedPrefs = {
    ...settingsController.store.tgApproval,
    allowedTgUserId: "999999999",
  };
  settingsController.store.tgApproval = updatedPrefs;
  tgMain.onSettingsChanged(updatedPrefs);

  assert.deepEqual(
    events,
    ["init-start", ["invalidate", {}], ["reconcile", { identityChanged: true }]],
    "first Settings edit during init must detect identity change against pre-seeded baseline"
  );

  resolveInit();
  await initPromise;
  // Subsequent edit with same recipient must not re-trigger identity change.
  tgMain.onSettingsChanged(updatedPrefs);
  assert.equal(events.filter((e) => Array.isArray(e) && e[0] === "reconcile").length, 1);
});

test("Telegram recipient identity includes both approval and delivery targets", () => {
  const tgMain = createTelegramApprovalMain({
    settingsController: makeSettingsController(),
    getUserDataDir: () => os.tmpdir(),
  });
  const base = tgMain.buildTelegramApprovalIdentitySignature({
    allowedTgUserId: "123456789",
    targetSessionKey: "telegram:200000001",
  });
  const diffUser = tgMain.buildTelegramApprovalIdentitySignature({
    allowedTgUserId: "987654321",
    targetSessionKey: "telegram:200000001",
  });
  const diffTarget = tgMain.buildTelegramApprovalIdentitySignature({
    allowedTgUserId: "123456789",
    targetSessionKey: "telegram:300000002",
  });
  assert.match(base, /"allowedTgUserId":"123456789"/);
  assert.match(base, /"targetSessionKey":"telegram:200000001"/);
  assert.notEqual(base, diffUser);
  assert.notEqual(base, diffTarget);
});

test("Telegram reply mappings rotate with token and recipient identity", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-tg-id-"));
  const settingsController = makeSettingsController();
  const invalidations = [];
  const logs = [];
  let companionOpts = null;
  let resetOffsetCalls = 0;

  const tgMain = createTelegramApprovalMain({
    settingsController,
    getUserDataDir: () => tmpDir,
    permLog: (msg) => logs.push(msg),
    createTelegramFetchTransport: () => ({}),
    createTelegramNativeRunner: () => ({
      syncSessionAutomationRoute: () => {},
      isPolling: () => true,
      resetOffset: () => {
        resetOffsetCalls += 1;
      },
      getRouteGeneration: () => 1,
    }),
    createTelegramDirectSend: () => ({
      invalidateMappings: (opts) => invalidations.push(opts),
      createCompletionNotificationContext: (entry) => ({ sessionId: entry.id }),
      isCompletionNotificationRouteCurrent: (ctx) => Boolean(ctx && ctx.routeCurrent),
      registerCompletionNotification: () => {},
    }),
    createTelegramCompanion: (opts) => {
      companionOpts = opts;
      return { onSnapshot: () => {} };
    },
    createTelegramMigrationController: () => ({
      getSnapshot: () => ({ state: "NATIVE_ACTIVE", transport: "native" }),
      init: async () => {},
      reconcileConfiguration: () => {},
      dispatch: () => {},
    }),
    createTelegramMigrationNudge: () => ({ sync: async () => {} }),
  });

  await tgMain.initTelegramMigrationController();

  // 1. Toggle direct send -> invalidates without marking notificationRouteChanged
  const toggled = { ...settingsController.store.tgApproval, r3DirectSendEnabled: true };
  settingsController.store.tgApproval = toggled;
  tgMain.onSettingsChanged(toggled);
  assert.deepEqual(invalidations.at(-1), { notificationRouteChanged: false });
  assert.equal(resetOffsetCalls, 0, "direct send toggle must not reset polling offset");

  // 2. Recipient change -> invalidates mappings, does NOT reset polling offset
  const newRecipient = { ...toggled, allowedTgUserId: "777777777" };
  settingsController.store.tgApproval = newRecipient;
  tgMain.onSettingsChanged(newRecipient);
  assert.deepEqual(invalidations.at(-1), {});
  assert.equal(resetOffsetCalls, 0, "recipient change must not reset polling offset");

  // 3. Token write with new token -> invalidates mappings AND resets polling offset
  const writeResult = tgMain.writeTelegramApprovalToken(
    "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"
  );
  assert.equal(writeResult.status, "ok");
  assert.equal(resetOffsetCalls, 1, "token identity change must reset polling offset");

  // 4. Companion uses createCompletionNotificationContext + isCompletionNotificationRouteCurrent
  assert.deepEqual(companionOpts.getNotificationContext({ id: "s1" }), { sessionId: "s1" });
  assert.equal(companionOpts.isNotificationRouteCurrent({ routeCurrent: true }), true);
  assert.equal(companionOpts.isNotificationRouteCurrent({ routeCurrent: false }), false);
  assert.equal(
    companionOpts.getNotifyOnComplete(),
    true,
    "r3DirectSendEnabled keeps bare completion notifications enabled"
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Telegram completion mappings capture the live agent PID outside the snapshot contract", async () => {
  const registered = [];
  let companionOpts = null;
  const sessions = new Map([
    ["s1", { agentPid: 4242, transcriptPath: "/home/u/.codex/sessions/2026/01/01/rollout.jsonl" }],
  ]);
  const tgMain = createTelegramApprovalMain({
    settingsController: makeSettingsController(),
    getUserDataDir: () => os.tmpdir(),
    getSessions: () => sessions,
    createTelegramFetchTransport: () => ({}),
    createTelegramNativeRunner: () => ({
      syncSessionAutomationRoute: () => {},
      isPolling: () => true,
      getRouteGeneration: () => 1,
    }),
    createTelegramDirectSend: () => ({
      registerCompletionNotification: (payload) => registered.push(payload),
    }),
    createTelegramCompanion: (opts) => {
      companionOpts = opts;
      return { onSnapshot: () => {} };
    },
    createTelegramMigrationController: () => ({
      getSnapshot: () => ({ state: "NATIVE_ACTIVE", transport: "native" }),
      init: async () => {},
      dispatch: () => {},
    }),
    createTelegramMigrationNudge: () => ({ sync: async () => {} }),
  });

  await tgMain.initTelegramMigrationController();
  companionOpts.onNotificationSent({
    entry: { id: "s1", agentId: "codex", sourcePid: 100 },
    messageId: 99,
    chatId: "2002",
    notificationContext: { frozen: true },
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].agentPid, 4242);
  assert.deepEqual(registered[0].notificationContext, { frozen: true });
});

test("Telegram Codex delivery binds known CLI sessions to their store and derives Codex home outside snapshot", async () => {
  let directSendOpts = null;
  const windowsAdapter = { name: "windows-console" };
  const codexQueueAdapter = { name: "codex-queue" };
  const sessions = new Map([
    [
      "s1",
      {
        agentPid: 5150,
        transcriptPath: "/custom/codex-home/sessions/2026/01/01/rollout-abc.jsonl",
      },
    ],
  ]);
  const tgMain = createTelegramApprovalMain({
    settingsController: makeSettingsController(),
    getUserDataDir: () => os.tmpdir(),
    getState: () => ({
      buildSessionSnapshot: () => ({ sessions: [{ id: "s1", agentId: "codex" }] }),
    }),
    getSessions: () => sessions,
    createWindowsConsoleInputDeliveryAdapter: () => windowsAdapter,
    createCodexQueueDeliveryAdapter: () => codexQueueAdapter,
    createTelegramFetchTransport: () => ({}),
    createTelegramNativeRunner: () => ({
      syncSessionAutomationRoute: () => {},
      isPolling: () => true,
      getRouteGeneration: () => 1,
    }),
    createTelegramDirectSend: (opts) => {
      directSendOpts = opts;
      return {};
    },
    createTelegramCompanion: () => ({ onSnapshot: () => {} }),
    createTelegramMigrationController: () => ({
      getSnapshot: () => ({ state: "NATIVE_ACTIVE", transport: "native" }),
      init: async () => {},
      dispatch: () => {},
    }),
    createTelegramMigrationNudge: () => ({ sync: async () => {} }),
  });

  await tgMain.initTelegramMigrationController();

  // Direct Send snapshot derives codexHome & agentPid outside shared snapshot
  const enriched = directSendOpts.getSessionSnapshot();
  assert.equal(enriched.sessions[0].agentPid, 5150);
  assert.equal(enriched.sessions[0].codexHome, path.normalize("/custom/codex-home"));

  // Adapter selection rules
  assert.strictEqual(
    directSendOpts.getDeliveryAdapter({ entry: { agentId: "claude-code" } }),
    windowsAdapter
  );
  assert.strictEqual(
    directSendOpts.getDeliveryAdapter({
      entry: { agentId: "codex", codexOriginator: "Codex Desktop" },
    }),
    codexQueueAdapter
  );
  assert.strictEqual(
    directSendOpts.getDeliveryAdapter({
      entry: { agentId: "codex", codexOriginator: "codex_cli_rs", codexHome: "/custom/codex-home" },
    }),
    codexQueueAdapter
  );
  assert.strictEqual(
    directSendOpts.getDeliveryAdapter({
      entry: { agentId: "codex", codexOriginator: "codex_cli_rs", codexHome: "" },
    }),
    windowsAdapter
  );
  assert.strictEqual(
    directSendOpts.getDeliveryAdapter({
      entry: { agentId: "codex", codexOriginator: "unknown_host" },
    }),
    codexQueueAdapter,
    "unknown Codex originators must use the queue guard and fall back instead of reaching Console"
  );
});
