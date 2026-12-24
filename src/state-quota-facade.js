// src/state-quota-facade.js — Account-wide quota facade over state-account-quota store

const { createAccountQuotaStore } = require("./state-account-quota");

function createQuotaFacadeController(kernel) {
  const { ctx, sessions } = kernel;

  // Account-wide rate-limit quota, keyed by reporting source — deliberately
  // NOT session state (see src/state-account-quota.js). Persistence is
  // opt-in via ctx so the many test-constructed state runtimes stay
  // filesystem-free; main.js passes the real path.
  const accountQuota = createAccountQuotaStore({
    persistPath: ctx.accountQuotaPersistPath || null,
    codexProfiles: ctx.codexProfiles,
    logWarn: console.warn,
  });

  function clearClaudeStatuslineAuthority(profileId = "local") {
    let cleared = 0;
    for (const session of sessions.values()) {
      if (!session || session.agentId !== "claude-code") continue;
      if ((session.profileId || "local") !== profileId) continue;
      if (session.contextUsageOrigin !== "claude-statusline") continue;
      session.contextUsageOrigin = null;
      cleared++;
    }
    return cleared;
  }

  // Account-wide rate-limit quota reported by one source (host prefix for
  // remotes, null for this machine). Session-independent by design.
  function updateAccountQuota(host, quotas = {}) {
    const changed = accountQuota.update(host, quotas);
    if (changed) kernel.emitSessionSnapshot();
    return changed;
  }

  function clearLocalClaudeQuota(options = {}) {
    const cleared = accountQuota.clearProvider(
      "claudeQuota",
      (sourceKey) => !sourceKey.startsWith("remote:")
    );
    if (!cleared) return 0;
    // An explicit opt-out is a data-lifecycle boundary, not a routine refresh:
    // persist it synchronously so a crash/restart cannot resurrect stale quota.
    accountQuota.flush();
    if (options.broadcast !== false) kernel.emitSessionSnapshot();
    return cleared;
  }

  // Kimi quota is collected only by the local, explicit API-key runtime. Its
  // durable commit seam reports persistence separately so the credentialId
  // binding journal can never claim a quota snapshot reached disk when it did
  // not.
  function commitLocalKimiQuota(kimiQuota) {
    const result = accountQuota.updateDetailed(null, { kimiQuota });
    if (!result.accepted) return { accepted: false, persisted: false };
    const persisted = accountQuota.flush();
    if (result.changed) kernel.emitSessionSnapshot();
    return { accepted: true, persisted: persisted === true };
  }

  function clearLocalKimiQuota(options = {}) {
    const cleared = accountQuota.clearProvider("kimiQuota", (sourceKey) => sourceKey === "");
    const persisted = cleared ? accountQuota.flush() === true : true;
    if (cleared && options.broadcast !== false) kernel.emitSessionSnapshot();
    return { cleared: cleared > 0, persisted };
  }

  function commitLocalDeepseekQuota(deepseekQuota) {
    const result = accountQuota.updateDetailed(null, { deepseekQuota });
    if (!result.accepted) return { accepted: false, persisted: false };
    const persisted = accountQuota.flush();
    if (result.changed) kernel.emitSessionSnapshot();
    return { accepted: true, persisted: persisted === true };
  }

  function clearLocalDeepseekQuota(options = {}) {
    const cleared = accountQuota.clearProvider("deepseekQuota", (sourceKey) => sourceKey === "");
    const persisted = cleared ? accountQuota.flush() === true : true;
    if (cleared && options.broadcast !== false) kernel.emitSessionSnapshot();
    return { cleared: cleared > 0, persisted };
  }

  // Distinct reporting sources that currently carry quota (this machine + WSL /
  // SSH remotes), UNmerged.
  function getQuotaSourceCount() {
    return accountQuota.snapshot({ mergeSources: false }).length;
  }

  function getAccountQuotaSnapshot(options = { mergeSources: false }) {
    return accountQuota.snapshot(options);
  }

  function prune() {
    return accountQuota.prune();
  }

  function flush() {
    return accountQuota.flush();
  }

  // Upgrade cleanup: older builds retained the last local quota even after the
  // user opted out. Remove those caches before the first snapshot.
  if (ctx.claudeQuotaCollectionEnabled === false) {
    clearLocalClaudeQuota({ broadcast: false });
  }
  if (ctx.kimiQuotaCollectionEnabled === false) {
    clearLocalKimiQuota({ broadcast: false });
  }
  if (ctx.deepseekBalanceCollectionEnabled === false) {
    clearLocalDeepseekQuota({ broadcast: false });
  }

  return {
    clearClaudeStatuslineAuthority,
    updateAccountQuota,
    clearLocalClaudeQuota,
    commitLocalKimiQuota,
    clearLocalKimiQuota,
    commitLocalDeepseekQuota,
    clearLocalDeepseekQuota,
    getQuotaSourceCount,
    getAccountQuotaSnapshot,
    prune,
    flush,
  };
}

module.exports = { createQuotaFacadeController };
