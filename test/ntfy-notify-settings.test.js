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
