"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const { createSlackNotifyMain } = require("../src/slack-notify-main");
const { createNtfyNotifyMain } = require("../src/ntfy-notify-main");

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");

describe("createSlackNotifyMain", () => {
  it("writes secrets, broadcasts status, redacts logs, and delegates sendTest", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-slack-main-"));
    try {
      const broadcasts = [];
      const logs = [];
      const webhookUrl = "https://hooks.slack.com/services/T11111/B22222/secretTokenXYZ";
      let sendTestCalls = 0;

      const slackMain = createSlackNotifyMain({
        settingsController: {
          get: (key) => {
            if (key === "slackNotify") {
              return {
                enabled: true,
                channelId: "",
                notifyOnDone: true,
                notifyOnError: true,
                notifyOnPermission: true,
                outputMode: "off",
              };
            }
            if (key === "lang") return "en";
            return null;
          },
        },
        getUserDataDir: () => tmpDir,
        permLog: (msg) => logs.push(msg),
        broadcastSettingsWindow: (channel, payload) => broadcasts.push({ channel, payload }),
        createSlackNotifyClient: (opts) => ({
          opts,
          sendTest: async () => {
            sendTestCalls += 1;
            return { status: "ok" };
          },
          prime: () => {},
          onSnapshot: () => {},
        }),
      });

      const writeRes = slackMain.writeSlackNotifySecrets({ webhookUrl, botToken: "" });
      assert.equal(writeRes.status, "ok");
      assert.equal(broadcasts.length, 1);
      assert.equal(broadcasts[0].channel, "remoteApproval:status-changed");
      assert.equal(broadcasts[0].payload.channel, "slack");
      assert.equal(broadcasts[0].payload.status.ready, true);
      assert.equal(broadcasts[0].payload.status.webhookConfigured, true);

      slackMain.slackNotifyLog("warn", "send failed", { error: `failed posting to ${webhookUrl}` });
      assert.equal(logs.length, 1);
      assert.ok(!logs[0].includes("secretTokenXYZ"), "webhook secret must be redacted from logs");
      assert.ok(logs[0].includes("<redacted>"));

      const clientA = slackMain.getSlackNotifyClient();
      const clientB = slackMain.getSlackNotifyClient();
      assert.strictEqual(clientA, clientB, "Slack client should be a lazy singleton");

      const testRes = await slackMain.sendSlackNotifyTest();
      assert.deepEqual(testRes, { status: "ok" });
      assert.equal(sendTestCalls, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("main.js wires createSlackNotifyMain and primes it during startup recovery", () => {
    assert.match(MAIN_SOURCE, /require\("\.\/slack-notify-main"\)/);
    assert.match(MAIN_SOURCE, /const slackNotifyMain = createSlackNotifyMain\(\{/);
    assert.match(
      MAIN_SOURCE,
      /slackNotifyMain\.getSlackNotifyClient\(\)\.prime\(recoveredSnapshot\)/
    );
  });
});

describe("createNtfyNotifyMain", () => {
  it("writes tokens, broadcasts status, redacts logs, and delegates sendTest", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-ntfy-main-"));
    try {
      const broadcasts = [];
      const logs = [];
      let storedToken = "";
      let sendTestCalls = 0;

      const ntfyMain = createNtfyNotifyMain({
        settingsController: {
          get: (key) => {
            if (key === "ntfyNotify") {
              return {
                enabled: true,
                serverUrl: "https://ntfy.sh",
                topic: "clawd-test-topic",
                notifyOnDone: true,
                notifyOnError: true,
                outputMode: "off",
              };
            }
            if (key === "lang") return "en";
            return null;
          },
        },
        getUserDataDir: () => tmpDir,
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(s, "utf8"),
          decryptString: (b) => b.toString("utf8"),
        },
        permLog: (msg) => logs.push(msg),
        broadcastSettingsWindow: (channel, payload) => broadcasts.push({ channel, payload }),
        ntfyNotifySettings: {
          ...require("../src/ntfy-notify-settings"),
          createNtfyTokenStore: () => ({
            readToken: () => storedToken,
            readMaskedToken: () => ({
              configured: Boolean(storedToken),
              masked: storedToken ? "tk_****" : "",
            }),
            writeToken: (tok) => {
              storedToken = tok;
              return { status: "ok" };
            },
          }),
        },
        createNtfyNotifyClient: (opts) => ({
          opts,
          getLastError: () => null,
          sendTest: async () => {
            sendTestCalls += 1;
            return { status: "ok" };
          },
          prime: () => {},
          onSnapshot: () => {},
        }),
      });

      const writeRes = ntfyMain.writeNtfyNotifyToken("tk_supersecretntfytoken");
      assert.equal(writeRes.status, "ok");
      assert.equal(broadcasts.length, 1);
      assert.equal(broadcasts[0].channel, "remoteApproval:status-changed");
      assert.equal(broadcasts[0].payload.channel, "ntfy");
      assert.equal(broadcasts[0].payload.status.ready, true);
      assert.equal(broadcasts[0].payload.status.tokenConfigured, true);

      ntfyMain.ntfyNotifyLog("warn", "publish failed", {
        status: 401,
        error: "bad token tk_supersecretntfytoken",
      });
      assert.equal(logs.length, 1);
      assert.ok(
        !logs[0].includes("tk_supersecretntfytoken"),
        "ntfy token must be redacted from logs"
      );
      assert.ok(logs[0].includes("<redacted>"));

      const clientA = ntfyMain.getNtfyNotifyClient();
      const clientB = ntfyMain.getNtfyNotifyClient();
      assert.strictEqual(clientA, clientB, "ntfy client should be a lazy singleton");

      const testRes = await ntfyMain.sendNtfyNotifyTest();
      assert.deepEqual(testRes, { status: "ok" });
      assert.equal(sendTestCalls, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("main.js wires createNtfyNotifyMain and primes it during startup recovery", () => {
    assert.match(MAIN_SOURCE, /require\("\.\/ntfy-notify-main"\)/);
    assert.match(MAIN_SOURCE, /const ntfyNotifyMain = createNtfyNotifyMain\(\{/);
    assert.match(
      MAIN_SOURCE,
      /ntfyNotifyMain\.getNtfyNotifyClient\(\)\.prime\(recoveredSnapshot\)/
    );
  });
});
