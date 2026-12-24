"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const remoteSshActions = require("../src/settings-actions-remote-ssh");
const settingsActions = require("../src/settings-actions");

describe("settings-actions-remote-ssh sibling module", () => {
  const EXPECTED_COMMANDS = [
    ["remoteSsh.add", "remoteSshAddProfile"],
    ["remoteSsh.update", "remoteSshUpdateProfile"],
    ["remoteSsh.delete", "remoteSshDeleteProfile"],
    ["remoteSsh.markDeployed", "remoteSshMarkDeployed"],
    ["remoteSsh.markRemoteNode", "remoteSshMarkRemoteNode"],
    ["remoteSsh.applyInstallationIdentity", "remoteSshApplyInstallationIdentity"],
    ["remoteSsh.beginIdentityRotation", "remoteSshBeginIdentityRotation"],
    ["remoteSsh.updateIdentityStep", "remoteSshUpdateIdentityStep"],
    ["remoteSsh.commitIdentityRotation", "remoteSshCommitIdentityRotation"],
    ["remoteSsh.forceRevoke", "remoteSshForceRevoke"],
    ["remoteSsh.beginRuntimeModeSwitch", "remoteSshBeginRuntimeModeSwitch"],
    ["remoteSsh.advanceRuntimeModeSwitch", "remoteSshAdvanceRuntimeModeSwitch"],
    ["remoteSsh.switchRuntimeMode", "remoteSshSwitchRuntimeMode"],
  ];

  it("exports all 13 Remote SSH commands with lockKey = 'remoteSsh' wired into commandRegistry", () => {
    for (const [registryKey, exportName] of EXPECTED_COMMANDS) {
      const fn = remoteSshActions[exportName];
      assert.strictEqual(typeof fn, "function", `missing export ${exportName}`);
      assert.strictEqual(fn.lockKey, "remoteSsh", `${exportName} must carry lockKey="remoteSsh"`);
      assert.strictEqual(
        settingsActions.commandRegistry[registryKey],
        fn,
        `commandRegistry["${registryKey}"] must reference ${exportName}`
      );
    }
  });

  it("validates profile add/delete directly through the sibling module", () => {
    const bad = remoteSshActions.remoteSshAddProfile({}, { snapshot: {} });
    assert.strictEqual(bad.status, "error");

    const delMissing = remoteSshActions.remoteSshDeleteProfile(
      { id: "missing" },
      { snapshot: { remoteSsh: { profiles: [] } } }
    );
    assert.strictEqual(delMissing.status, "ok");
  });
});
