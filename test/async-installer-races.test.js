"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { registerAntigravityStatuslineAsync } = require("../hooks/antigravity-install");
const { registerOpenClawPluginAsync } = require("../hooks/openclaw-install");
const { registerReasonixHooksAsync } = require("../hooks/reasonix-install");
const { createIntegrationSyncRuntime } = require("../src/integration-sync");

const tempDirs = [];

function makeSettingsPath(value) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-installer-race-"));
  tempDirs.push(dir);
  const settingsPath = path.join(dir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify(value));
  return settingsPath;
}

const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, "utf8"));

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("async installers", () => {
  it("keeps an Antigravity settings edit made while the command is being built", async () => {
    const settingsPath = makeSettingsPath({ theme: "old" });
    const pending = registerAntigravityStatuslineAsync({
      settingsPath,
      nodeBin: process.execPath,
      silent: true,
    });
    fs.writeFileSync(settingsPath, JSON.stringify({ theme: "new", model: "added" }));
    assert.strictEqual((await pending).changed, true);
    const settings = readJson(settingsPath);
    assert.strictEqual(settings.theme, "new");
    assert.strictEqual(settings.model, "added");
    assert.ok(settings.statusLine);
  });

  it("does not take an Antigravity statusline slot the user filled meanwhile", async () => {
    const settingsPath = makeSettingsPath({});
    const pending = registerAntigravityStatuslineAsync({
      settingsPath,
      nodeBin: process.execPath,
      silent: true,
    });
    const own = { statusLine: { command: "my-statusline", enabled: true } };
    fs.writeFileSync(settingsPath, JSON.stringify(own));
    assert.strictEqual((await pending).skippedExisting, true);
    assert.deepStrictEqual(readJson(settingsPath), own);
  });

  it("keeps a Reasonix settings edit made while the command is being built", async () => {
    const settingsPath = makeSettingsPath({ model: "old" });
    const pending = registerReasonixHooksAsync({
      settingsPath,
      nodeBin: process.execPath,
      silent: true,
    });
    fs.writeFileSync(settingsPath, JSON.stringify({ model: "new" }));
    assert.ok((await pending).added > 0);
    const settings = readJson(settingsPath);
    assert.strictEqual(settings.model, "new");
    assert.ok(settings.hooks);
  });

  it("stops waiting for an OpenClaw CLI that never exits", async () => {
    const settingsPath = makeSettingsPath({});
    let killed = false;
    const child = Object.assign(new EventEmitter(), {
      kill: () => {
        killed = true;
      },
    });
    const result = await registerOpenClawPluginAsync({
      stateDir: path.dirname(settingsPath),
      configPath: path.join(path.dirname(settingsPath), "openclaw.json"),
      openclawCommandAvailable: true,
      useCliFallback: true,
      installTimeoutMs: 20,
      spawn: () => child,
      silent: true,
    });
    assert.strictEqual(result.status, "error");
    assert.match(result.message, /timed out/);
    assert.strictEqual(killed, true);
  });

  it("skips an agent turned off while the startup sync is resolving Node", async () => {
    let enabled = true;
    let synced = 0;
    const runtime = createIntegrationSyncRuntime({
      platform: "linux",
      shouldManageClaudeHooks: () => false,
      shouldSyncAgentIntegration: (id) => enabled && id === "antigravity-cli",
      ctx: {
        resolveNodeBinAsyncImpl: async () => {
          enabled = false;
        },
        syncAntigravityHooksImpl: () => {
          synced++;
        },
      },
    });
    await runtime.syncEnabledStartupIntegrations();
    assert.strictEqual(synced, 0);
  });
});
