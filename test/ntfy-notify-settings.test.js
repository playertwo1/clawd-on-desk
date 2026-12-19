"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const prefs = require("../src/prefs");
const ntfySettings = require("../src/ntfy-notify-settings");

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-ntfy-settings-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeSafeStorage({ available = true, backend = "dpapi" } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (text) => Buffer.from(`enc:${text}`, "utf8"),
    decryptString: (buf) => {
      const str = buf.toString("utf8");
      if (!str.startsWith("enc:")) throw new Error("invalid ciphertext");
      return str.slice(4);
    },
  };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("ntfyNotify preferences & validation", () => {
  it("defaults off in prefs.getDefaults() and on schema upgrade", () => {
    const defaults = prefs.getDefaults();
    assert.deepStrictEqual(defaults.ntfyNotify, {
      enabled: false,
      serverUrl: "https://ntfy.sh",
      topic: "",
      notifyOnDone: true,
      notifyOnError: true,
      outputMode: "off",
    });

    const upgraded = prefs.validate(prefs.migrate({ version: 20 }));
    assert.strictEqual(upgraded.ntfyNotify.enabled, false);
    assert.strictEqual(upgraded.ntfyNotify.outputMode, "off");
  });

  it("validates server URLs, topics, and detects insecure non-localhost HTTP", () => {
    assert.strictEqual(ntfySettings.isValidServerUrl("https://ntfy.sh"), true);
    assert.strictEqual(ntfySettings.isValidServerUrl("http://127.0.0.1:8080"), true);
    assert.strictEqual(ntfySettings.isValidServerUrl("http://ntfy.local:8080"), true);
    assert.strictEqual(ntfySettings.isValidServerUrl("ftp://ntfy.sh"), false);
    assert.strictEqual(ntfySettings.isValidServerUrl("https://user:pass@ntfy.sh"), false);
    assert.strictEqual(ntfySettings.isValidServerUrl("https://ntfy.sh\n"), false);

    assert.strictEqual(ntfySettings.isInsecureHttpUrl("https://ntfy.sh"), false);
    assert.strictEqual(ntfySettings.isInsecureHttpUrl("http://localhost:8080"), false);
    assert.strictEqual(ntfySettings.isInsecureHttpUrl("http://127.0.0.1:8080"), false);
    assert.strictEqual(ntfySettings.isInsecureHttpUrl("http://ntfy.example.com"), true);

    assert.strictEqual(ntfySettings.isValidTopic("clawd-alerts_1"), true);
    assert.strictEqual(ntfySettings.isValidTopic("bad/topic"), false);
    assert.strictEqual(ntfySettings.isValidTopic("bad topic"), false);
    assert.strictEqual(ntfySettings.isValidTopic("bad\ntopic"), false);

    assert.strictEqual(
      ntfySettings.validateNtfyNotify({ enabled: true, serverUrl: "https://ntfy.sh", topic: "" }).status,
      "error"
    );
    assert.strictEqual(
      ntfySettings.validateNtfyNotify({
        enabled: true,
        serverUrl: "https://ntfy.sh/",
        topic: "my-topic",
        notifyOnDone: true,
        notifyOnError: false,
        outputMode: "off",
      }).status,
      "ok"
    );
    assert.strictEqual(
      ntfySettings.normalizeServerUrl("https://ntfy.sh///"),
      "https://ntfy.sh"
    );
  });

  it("defaults empty or unset serverUrl to https://ntfy.sh and strips trailing slashes from valid URLs", () => {
    assert.strictEqual(ntfySettings.normalizeServerUrl(undefined), "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeServerUrl(""), "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeServerUrl("   "), "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeServerUrl("  https://ntfy.example.com///  "), "https://ntfy.example.com");

    assert.strictEqual(ntfySettings.normalizeNtfyNotify({}).serverUrl, "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeNtfyNotify({ serverUrl: undefined }).serverUrl, "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeNtfyNotify({ serverUrl: "" }).serverUrl, "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeNtfyNotify({ serverUrl: "   " }).serverUrl, "https://ntfy.sh");

    for (const cfg of [
      { enabled: true, topic: "my-topic" },
      { enabled: true, serverUrl: undefined, topic: "my-topic" },
      { enabled: true, serverUrl: "", topic: "my-topic" },
      { enabled: true, serverUrl: "   ", topic: "my-topic" },
    ]) {
      const state = ntfySettings.readiness(cfg);
      assert.strictEqual(state.ready, true);
      assert.strictEqual(state.config.serverUrl, "https://ntfy.sh");
      assert.strictEqual(state.endpointUrl, "https://ntfy.sh/my-topic");
    }
  });

  it("fails closed on invalid string and non-string serverUrl values across normalize, prefs.validate, and readiness", () => {
    const invalidStrings = [
      "not-a-url",
      "///",
      "http://",
      "ftp://ntfy.internal",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://user:pass@ntfy.internal",
      "https://ntfy.sh\n",
      "https://ntfy.internal\r\n",
      "\n",
      `https://ntfy.sh${" ".repeat(2040)}\n`,
    ];

    for (const bad of invalidStrings) {
      const normalizedUrl = ntfySettings.normalizeServerUrl(bad);
      assert.notStrictEqual(normalizedUrl, "https://ntfy.sh", `must not fall back to https://ntfy.sh for ${JSON.stringify(bad)}`);
      assert.strictEqual(typeof normalizedUrl, "string");
      assert.ok(normalizedUrl.length > 0 && normalizedUrl.length <= 2048);
      assert.strictEqual(ntfySettings.isValidServerUrl(normalizedUrl), false);

      const normalizedCfg = ntfySettings.normalizeNtfyNotify({
        enabled: true,
        serverUrl: bad,
        topic: "private-topic",
      });
      assert.notStrictEqual(normalizedCfg.serverUrl, "https://ntfy.sh");
      assert.strictEqual(ntfySettings.isValidServerUrl(normalizedCfg.serverUrl), false);

      const validatedPrefs = prefs.validate({
        ntfyNotify: {
          enabled: true,
          serverUrl: bad,
          topic: "private-topic",
        },
      });
      assert.notStrictEqual(validatedPrefs.ntfyNotify.serverUrl, "https://ntfy.sh");
      assert.strictEqual(ntfySettings.isValidServerUrl(validatedPrefs.ntfyNotify.serverUrl), false);

      const state = ntfySettings.readiness(validatedPrefs.ntfyNotify);
      assert.strictEqual(state.ready, false);
      assert.strictEqual(state.reason, "invalid-server-url");
    }

    // Trimmed invalid strings are preserved and bounded to 2048 characters for form repair
    assert.strictEqual(ntfySettings.normalizeServerUrl("  ftp://ntfy.internal  "), "ftp://ntfy.internal");
    const longInvalid = `  ${"x".repeat(2500)}  `;
    const boundedInvalid = ntfySettings.normalizeServerUrl(longInvalid);
    assert.strictEqual(boundedInvalid.length, 2048);
    assert.strictEqual(boundedInvalid, "x".repeat(2048));
    assert.strictEqual(ntfySettings.isValidServerUrl(boundedInvalid), false);

    // Non-string, non-undefined values coerce to a non-empty invalid marker string
    const nonStrings = [123, 0, true, false, null, {}, ["https://ntfy.internal"]];
    for (const bad of nonStrings) {
      const normalizedUrl = ntfySettings.normalizeServerUrl(bad);
      assert.strictEqual(typeof normalizedUrl, "string");
      assert.ok(normalizedUrl.length > 0);
      assert.notStrictEqual(normalizedUrl, "https://ntfy.sh");
      assert.strictEqual(ntfySettings.isValidServerUrl(normalizedUrl), false);

      const normalizedCfg = ntfySettings.normalizeNtfyNotify({
        enabled: true,
        serverUrl: bad,
        topic: "private-topic",
      });
      assert.strictEqual(typeof normalizedCfg.serverUrl, "string");
      assert.ok(normalizedCfg.serverUrl.length > 0);
      assert.notStrictEqual(normalizedCfg.serverUrl, "https://ntfy.sh");
      assert.strictEqual(ntfySettings.isValidServerUrl(normalizedCfg.serverUrl), false);

      const validatedPrefs = prefs.validate({
        ntfyNotify: {
          enabled: true,
          serverUrl: bad,
          topic: "private-topic",
        },
      });
      assert.notStrictEqual(validatedPrefs.ntfyNotify.serverUrl, "https://ntfy.sh");
      assert.strictEqual(ntfySettings.isValidServerUrl(validatedPrefs.ntfyNotify.serverUrl), false);

      const state = ntfySettings.readiness(validatedPrefs.ntfyNotify);
      assert.strictEqual(state.ready, false);
      assert.strictEqual(state.reason, "invalid-server-url");

      // Also surfaces invalid-server-url when disabled
      const disabledState = ntfySettings.readiness({
        enabled: false,
        serverUrl: bad,
        topic: "private-topic",
      });
      assert.strictEqual(disabledState.ready, false);
      assert.strictEqual(disabledState.reason, "invalid-server-url");
    }
  });
});

describe("ntfy token store", () => {
  it("refuses plaintext storage when safeStorage is unavailable or basic_text", () => {
    const dir = makeTempDir();
    const recordPath = path.join(dir, "ntfy-notify-token.json");

    const unavailableStore = ntfySettings.createNtfyTokenStore({
      safeStorage: makeFakeSafeStorage({ available: false }),
      recordPath,
    });
    const res1 = unavailableStore.writeToken("tk_secret_token_123456");
    assert.strictEqual(res1.status, "error");
    assert.strictEqual(res1.code, "secure-storage-unavailable");
    assert.strictEqual(fs.existsSync(recordPath), false);

    const basicTextStore = ntfySettings.createNtfyTokenStore({
      safeStorage: makeFakeSafeStorage({ available: true, backend: "basic_text" }),
      recordPath,
    });
    const res2 = basicTextStore.writeToken("tk_secret_token_123456");
    assert.strictEqual(res2.status, "error");
    assert.strictEqual(res2.code, "secure-storage-unavailable");
    assert.strictEqual(fs.existsSync(recordPath), false);
  });

  it("encrypts token, returns only masked info, and clears cleanly", () => {
    const dir = makeTempDir();
    const recordPath = path.join(dir, "ntfy-notify-token.json");
    const store = ntfySettings.createNtfyTokenStore({
      safeStorage: makeFakeSafeStorage({ available: true, backend: "dpapi" }),
      recordPath,
    });

    assert.strictEqual(fs.existsSync(recordPath), false);
    assert.strictEqual(store.readToken(), "");

    const saveRes = store.writeToken("tk_super_secret_token_9876");
    assert.strictEqual(saveRes.status, "ok");
    assert.strictEqual(saveRes.configured, true);
    assert.ok(!saveRes.masked.includes("super_secret"));
    assert.strictEqual(fs.existsSync(recordPath), true);

    const rawOnDisk = fs.readFileSync(recordPath, "utf8");
    assert.ok(!rawOnDisk.includes("tk_super_secret_token_9876"), "disk file must not store plaintext token");

    const maskedInfo = store.readMaskedToken();
    assert.strictEqual(maskedInfo.configured, true);
    assert.ok(!maskedInfo.masked.includes("super_secret"));
    assert.strictEqual(store.readToken(), "tk_super_secret_token_9876");

    const clearRes = store.writeToken("");
    assert.strictEqual(clearRes.status, "ok");
    assert.strictEqual(clearRes.configured, false);
    assert.strictEqual(fs.existsSync(recordPath), false);
  });
});
