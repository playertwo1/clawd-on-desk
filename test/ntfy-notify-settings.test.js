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
      ntfySettings.validateNtfyNotify({ enabled: true, serverUrl: "https://ntfy.sh", topic: "" })
        .status,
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
    assert.strictEqual(ntfySettings.normalizeServerUrl("https://ntfy.sh///"), "https://ntfy.sh");
  });

  it("defaults empty or unset serverUrl to https://ntfy.sh and strips trailing slashes from valid URLs", () => {
    assert.strictEqual(ntfySettings.normalizeServerUrl(undefined), "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeServerUrl(""), "https://ntfy.sh");
    assert.strictEqual(ntfySettings.normalizeServerUrl("   "), "https://ntfy.sh");
    assert.strictEqual(
      ntfySettings.normalizeServerUrl("  https://ntfy.example.com///  "),
      "https://ntfy.example.com"
    );

    assert.strictEqual(ntfySettings.normalizeNtfyNotify({}).serverUrl, "https://ntfy.sh");
    assert.strictEqual(
      ntfySettings.normalizeNtfyNotify({ serverUrl: undefined }).serverUrl,
      "https://ntfy.sh"
    );
    assert.strictEqual(
      ntfySettings.normalizeNtfyNotify({ serverUrl: "" }).serverUrl,
      "https://ntfy.sh"
    );
    assert.strictEqual(
      ntfySettings.normalizeNtfyNotify({ serverUrl: "   " }).serverUrl,
      "https://ntfy.sh"
    );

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
      assert.notStrictEqual(
        normalizedUrl,
        "https://ntfy.sh",
        `must not fall back to https://ntfy.sh for ${JSON.stringify(bad)}`
      );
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
    assert.strictEqual(
      ntfySettings.normalizeServerUrl("  ftp://ntfy.internal  "),
      "ftp://ntfy.internal"
    );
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
    assert.ok(
      !rawOnDisk.includes("tk_super_secret_token_9876"),
      "disk file must not store plaintext token"
    );

    const maskedInfo = store.readMaskedToken();
    assert.strictEqual(maskedInfo.configured, true);
    assert.ok(!maskedInfo.masked.includes("super_secret"));
    assert.strictEqual(store.readToken(), "tk_super_secret_token_9876");

    const clearRes = store.writeToken("");
    assert.strictEqual(clearRes.status, "ok");
    assert.strictEqual(clearRes.configured, false);
    assert.strictEqual(fs.existsSync(recordPath), false);
  });

  it("caches decrypted token across readToken and readMaskedToken and updates or clears cache on writeToken", () => {
    const dir = makeTempDir();
    const recordPath = path.join(dir, "ntfy-notify-token.json");
    const seedStore = ntfySettings.createNtfyTokenStore({
      safeStorage: makeFakeSafeStorage({ available: true, backend: "dpapi" }),
      recordPath,
    });
    assert.strictEqual(seedStore.writeToken("tk_cached_secret_token_1234").status, "ok");

    let readFileSyncCalls = 0;
    let decryptCalls = 0;
    const countingFs = {
      ...fs,
      readFileSync: (...args) => {
        readFileSyncCalls += 1;
        return fs.readFileSync(...args);
      },
    };
    const baseSafeStorage = makeFakeSafeStorage({ available: true, backend: "dpapi" });
    const countingSafeStorage = {
      ...baseSafeStorage,
      decryptString: (buf) => {
        decryptCalls += 1;
        return baseSafeStorage.decryptString(buf);
      },
    };

    const store = ntfySettings.createNtfyTokenStore({
      fs: countingFs,
      safeStorage: countingSafeStorage,
      recordPath,
    });

    // Repeated readMaskedToken and readToken calls perform at most one disk read and one decrypt
    const masked1 = store.readMaskedToken();
    const masked2 = store.readMaskedToken();
    assert.strictEqual(masked1.configured, true);
    assert.strictEqual(masked1.decryptable, true);
    assert.strictEqual(masked1.masked, "tk_c......1234");
    assert.deepStrictEqual(masked2, masked1);
    assert.strictEqual(store.readToken(), "tk_cached_secret_token_1234");
    assert.strictEqual(store.readToken(), "tk_cached_secret_token_1234");
    assert.strictEqual(readFileSyncCalls, 1);
    assert.strictEqual(decryptCalls, 1);

    // writeToken updates the in-memory cache without requiring re-decryption on reads
    const updateRes = store.writeToken("tk_updated_secret_token_5678");
    assert.strictEqual(updateRes.status, "ok");
    const readsAfterUpdate = readFileSyncCalls;
    const decryptsAfterUpdate = decryptCalls;

    assert.strictEqual(store.readToken(), "tk_updated_secret_token_5678");
    const updatedMasked = store.readMaskedToken();
    assert.strictEqual(updatedMasked.configured, true);
    assert.strictEqual(updatedMasked.decryptable, true);
    assert.strictEqual(updatedMasked.masked, "tk_u......5678");
    assert.strictEqual(readFileSyncCalls, readsAfterUpdate);
    assert.strictEqual(decryptCalls, decryptsAfterUpdate);

    // writeToken("") clears disk and updates cache to empty without extra reads/decrypts
    const clearRes = store.writeToken("");
    assert.strictEqual(clearRes.status, "ok");
    const readsAfterClear = readFileSyncCalls;
    const decryptsAfterClear = decryptCalls;

    assert.strictEqual(store.readToken(), "");
    assert.deepStrictEqual(store.readMaskedToken(), {
      configured: false,
      masked: "",
      decryptable: false,
    });
    assert.strictEqual(readFileSyncCalls, readsAfterClear);
    assert.strictEqual(decryptCalls, decryptsAfterClear);
  });

  it("does not cache transient safeStorage decryption failures and recovers when keychain unlocks", () => {
    const dir = makeTempDir();
    const recordPath = path.join(dir, "ntfy-notify-token.json");
    const baseSafeStorage = makeFakeSafeStorage({ available: true, backend: "dpapi" });
    const seedStore = ntfySettings.createNtfyTokenStore({
      safeStorage: baseSafeStorage,
      recordPath,
    });
    assert.strictEqual(seedStore.writeToken("tk_keychain_unlock_token_9999").status, "ok");

    let unlocked = false;
    let decryptCalls = 0;
    const toggleSafeStorage = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "dpapi",
      encryptString: (text) => baseSafeStorage.encryptString(text),
      decryptString: (buf) => {
        decryptCalls += 1;
        if (!unlocked) throw new Error("keychain locked");
        return baseSafeStorage.decryptString(buf);
      },
    };

    const store = ntfySettings.createNtfyTokenStore({
      safeStorage: toggleSafeStorage,
      recordPath,
    });

    assert.strictEqual(store.readToken(), "");
    const lockedMasked = store.readMaskedToken();
    assert.strictEqual(lockedMasked.configured, true);
    assert.strictEqual(lockedMasked.decryptable, false);
    assert.strictEqual(lockedMasked.reason, "secure-storage-unavailable");
    assert.strictEqual(decryptCalls, 2);

    // Once unlocked, next read succeeds and populates the cache
    unlocked = true;
    const unlockedMasked = store.readMaskedToken();
    assert.strictEqual(unlockedMasked.configured, true);
    assert.strictEqual(unlockedMasked.decryptable, true);
    assert.strictEqual(unlockedMasked.masked, "tk_k......9999");
    assert.strictEqual(store.readToken(), "tk_keychain_unlock_token_9999");
    assert.strictEqual(decryptCalls, 3);
  });

  it("invalidates cache when writeToken fails to save or unlink so reads match disk state", () => {
    const dir = makeTempDir();
    const recordPath = path.join(dir, "ntfy-notify-token.json");
    const baseSafeStorage = makeFakeSafeStorage({ available: true, backend: "dpapi" });

    let readFileSyncCalls = 0;
    let failEncrypt = false;
    let failUnlink = false;
    const controllableFs = {
      ...fs,
      readFileSync: (...args) => {
        readFileSyncCalls += 1;
        return fs.readFileSync(...args);
      },
      unlinkSync: (...args) => {
        if (failUnlink) {
          const err = new Error("permission denied");
          err.code = "EACCES";
          throw err;
        }
        return fs.unlinkSync(...args);
      },
    };
    const controllableSafeStorage = {
      ...baseSafeStorage,
      encryptString: (text) => {
        if (failEncrypt) throw new Error("encrypt failed");
        return baseSafeStorage.encryptString(text);
      },
    };

    const store = ntfySettings.createNtfyTokenStore({
      fs: controllableFs,
      safeStorage: controllableSafeStorage,
      recordPath,
    });

    assert.strictEqual(store.writeToken("tk_initial_secret_token_1111").status, "ok");
    assert.strictEqual(store.readToken(), "tk_initial_secret_token_1111");
    const readsBeforeSaveFailure = readFileSyncCalls;

    // Save failure invalidates cache; next read re-syncs from disk
    failEncrypt = true;
    const saveErr = store.writeToken("tk_second_secret_token_2222");
    assert.strictEqual(saveErr.status, "error");
    failEncrypt = false;

    assert.strictEqual(store.readToken(), "tk_initial_secret_token_1111");
    assert.strictEqual(readFileSyncCalls, readsBeforeSaveFailure + 1);

    // Unlink failure invalidates cache; next read re-syncs from disk
    const readsBeforeUnlinkFailure = readFileSyncCalls;
    failUnlink = true;
    const unlinkErr = store.writeToken("");
    assert.strictEqual(unlinkErr.status, "error");
    assert.strictEqual(unlinkErr.code, "write-failed");
    failUnlink = false;

    assert.strictEqual(store.readToken(), "tk_initial_secret_token_1111");
    assert.strictEqual(readFileSyncCalls, readsBeforeUnlinkFailure + 1);
  });
});
