"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseEnvText,
  writeEnvFileAtomic,
  readEnvFileStatus,
  maskSecret,
} = require("../src/channel-secrets-env");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clawd-channel-secrets-env-"));
}

test("parseEnvText parses uppercase env assignments and ignores comments/blank lines", () => {
  const parsed = parseEnvText(
    "\n# comment\nFOO_BAR = hello world \r\nBAZ_1=abc=def\nignored=nope\n"
  );
  assert.deepEqual(parsed, {
    FOO_BAR: "hello world",
    BAZ_1: "abc=def",
  });
  assert.deepEqual(parseEnvText(""), {});
});

test("maskSecret supports default ASCII and custom Unicode masks", () => {
  assert.equal(maskSecret(""), "");
  assert.equal(maskSecret("   "), "");
  assert.equal(maskSecret("short9999"), "****");
  assert.equal(maskSecret("0123456789"), "0123......6789");
  assert.equal(maskSecret("short", { shortMask: "••••", ellipsis: "……" }), "••••");
  assert.equal(maskSecret("ABCDEFGHIJ", { shortMask: "••••", ellipsis: "……" }), "ABCD……GHIJ");
});

test("readEnvFileStatus inspects existsSync and statSync without calling readFileSync", () => {
  const dir = tempDir();
  try {
    const filePath = path.join(dir, "secrets.env");
    assert.deepEqual(readEnvFileStatus({ fs, filePath }), { fileExists: false, mtimeMs: 0 });

    fs.writeFileSync(filePath, "SECRET=top-secret\n", "utf8");
    const noReadFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "readFileSync") {
          return () => {
            throw new Error("readFileSync must not be called");
          };
        }
        return Reflect.get(target, prop);
      },
    });
    const status = readEnvFileStatus({ fs: noReadFs, filePath });
    assert.equal(status.fileExists, true);
    assert.ok(status.mtimeMs > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeEnvFileAtomic uses openSync wx 0o600 when available and falls back to writeFileSync when omitted", () => {
  const dir = tempDir();
  try {
    const filePath1 = path.join(dir, "sub", "one.env");
    writeEnvFileAtomic({ fs, path, filePath: filePath1, text: "A=1\n" });
    assert.equal(fs.readFileSync(filePath1, "utf8"), "A=1\n");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(filePath1).mode & 0o777, 0o600);
    }

    // Fallback when openSync/closeSync are omitted by a mock fs
    const filePath2 = path.join(dir, "two.env");
    let usedWriteFileSyncPath = null;
    const minimalFs = {
      mkdirSync: fs.mkdirSync.bind(fs),
      writeFileSync: (target, data, opts) => {
        usedWriteFileSyncPath = target;
        return fs.writeFileSync(target, data, opts);
      },
      chmodSync: fs.chmodSync.bind(fs),
      renameSync: fs.renameSync.bind(fs),
      unlinkSync: fs.unlinkSync.bind(fs),
    };
    writeEnvFileAtomic({ fs: minimalFs, path, filePath: filePath2, text: "B=2\n" });
    assert.equal(typeof usedWriteFileSyncPath, "string");
    assert.equal(fs.readFileSync(filePath2, "utf8"), "B=2\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeEnvFileAtomic cleans up temp file on rename failure and preserves destination", () => {
  const dir = tempDir();
  try {
    const filePath = path.join(dir, "secrets.env");
    fs.writeFileSync(filePath, "OLD=1\n", "utf8");
    const failingFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "renameSync")
          return () => {
            throw new Error("rename failed");
          };
        return Reflect.get(target, prop);
      },
    });
    assert.throws(
      () => writeEnvFileAtomic({ fs: failingFs, path, filePath, text: "NEW=2\n" }),
      /rename failed/
    );
    assert.equal(fs.readFileSync(filePath, "utf8"), "OLD=1\n");
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      []
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
