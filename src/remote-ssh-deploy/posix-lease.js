"use strict";

const path = require("path");

const { buildSshArgs } = require("../remote-ssh-runtime");
const { buildRemoteNodeEvalCommand } = require("../remote-ssh-node");
const { resolveRemoteRuntimeLayout, assertPosixRemoteLayout } = require("../remote-ssh-layout");
const { quoteForPosixShellArg } = require("../remote-ssh-quote");
const { spawnAndWait, formatExit } = require("./shared");

// ── Deploy ──

const INSTALL_ID_RE = /^[a-f0-9]{64}$/;
const LEASE_ID_RE = /^[a-f0-9]{32}$/;

function compactJson(value) {
  return `${JSON.stringify(value)}\n`;
}

function assertLeaseCommand(layout, leaseId, remoteNode) {
  assertPosixRemoteLayout(layout);
  const js = [
    "const fs=require('fs');",
    `const p=${JSON.stringify(path.posix.join(layout.deployLockDir, "owner"))};`,
    "let o;try{o=JSON.parse(fs.readFileSync(p,'utf8'))}catch{process.exit(91)}",
    `if(o.leaseId!==${JSON.stringify(leaseId)}||o.runtimeKey!==${JSON.stringify(layout.runtimeKey)}||o.layoutVersion!==${layout.layoutVersion})process.exit(92);`,
  ].join("");
  return buildRemoteNodeEvalCommand(remoteNode, js);
}

function fencedCommand(layout, leaseId, remoteNode, command) {
  assertPosixRemoteLayout(layout);
  return `${assertLeaseCommand(layout, leaseId, remoteNode)} && (\n${command}\n)`;
}

async function resolveRemoteHome({ profile, spawn, runtime }) {
  if (profile.remotePlatform === "win32") throw new TypeError("POSIX remote layout required");
  const command = "printf 'CLAWD_REMOTE_HOME=%s\\n' \"$HOME\"";
  const result = await spawnAndWait(spawn, "ssh", buildSshArgs(profile).concat([command]), {
    profile,
    runtime,
  });
  if (result.code !== 0) {
    return { ok: false, message: result.stderr || `ssh exited ${formatExit(result)}` };
  }
  const match = String(result.stdout || "").match(
    /(?:^|\n)CLAWD_REMOTE_HOME=([^\r\n]+)(?:\r?\n|$)/
  );
  if (!match) return { ok: false, message: "Remote HOME could not be resolved" };
  try {
    const layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: match[1],
    });
    assertPosixRemoteLayout(layout);
    return { ok: true, layout };
  } catch (err) {
    return { ok: false, message: err && err.message };
  }
}

async function acquireDeployLock({
  profile,
  layout,
  installId,
  leaseId,
  spawn,
  runtime,
  now = Date.now,
}) {
  assertPosixRemoteLayout(layout);
  if (runtime && typeof runtime.setManagedLockStage === "function") {
    runtime.setManagedLockStage("acquire-attempted");
  }
  const owner = {
    leaseId,
    installId,
    profileId: profile.id,
    runtimeKey: layout.runtimeKey,
    layoutVersion: layout.layoutVersion,
    acquiredAt: now(),
  };
  const lock = quoteForPosixShellArg(layout.deployLockDir);
  const ownerPath = quoteForPosixShellArg(path.posix.join(layout.deployLockDir, "owner"));
  const tmpPath = quoteForPosixShellArg(
    path.posix.join(layout.deployLockDir, `.owner-${leaseId}.tmp`)
  );
  const command = [
    "umask 077",
    `if mkdir ${lock} 2>/dev/null; then`,
    `  if cat > ${tmpPath} && mv -f ${tmpPath} ${ownerPath}; then exit 0; fi`,
    `  rm -f ${tmpPath}`,
    `  rmdir ${lock} 2>/dev/null || true`,
    "  exit 75",
    "fi",
    `if [ -f ${ownerPath} ]; then cat ${ownerPath}; exit 73; fi`,
    "exit 74",
  ].join("\n");
  const result = await spawnAndWait(spawn, "ssh", buildSshArgs(profile).concat([command]), {
    profile,
    stdin: compactJson(owner),
    runtime,
    role: "deploy-lock-acquire",
    mutation: true,
  });
  if (result.commandDecodeFailed) {
    return { ok: false, reason: "remote_base64_unavailable", message: result.stderr };
  }
  if (result.code === 0) {
    if (runtime && typeof runtime.setManagedLockStage === "function") {
      runtime.setManagedLockStage("lock-owned");
    }
    return { ok: true, owner };
  }
  if (result.code === 73 || result.code === 74) {
    // The remote command proved that this lease never acquired the lock.
    // Keep the transport usable even though the remote lock itself may need
    // another owner (73) or manual inspection (74).
    if (runtime && typeof runtime.setManagedLockStage === "function") {
      runtime.setManagedLockStage("before-acquire");
    }
  } else {
    // Code 75 means mkdir may have succeeded but owner persistence/cleanup did
    // not. Any other unexpected result is likewise unsafe to treat as a
    // cleanly unowned lock.
    const err = Object.assign(
      new Error("Remote deployment lock acquisition requires manual inspection"),
      {
        name: "TransportRecoveryError",
        code: "lock_acquire_unknown",
        recoveryCode: "manual_lock_inspection_required",
        drainVerified: true,
      }
    );
    if (runtime && typeof runtime.invalidateManagedOperation === "function") {
      try {
        runtime.invalidateManagedOperation(err);
      } catch {}
    }
    throw err;
  }
  const reason =
    result.code === 73
      ? "lock_busy"
      : result.code === 74
        ? "lock_owner_invalid"
        : "lock_acquire_failed";
  return {
    ok: false,
    reason,
    ownerSummary: String(result.stdout || "")
      .trim()
      .slice(0, 500),
    message:
      reason === "lock_busy"
        ? "Another Clawd deployment owns this remote runtime; try again later."
        : `Remote deployment lock is unavailable at ${layout.deployLockDir}; do not remove it until all deployers are stopped.`,
  };
}

async function releaseDeployLock({ profile, layout, leaseId, remoteNode, spawn, runtime }) {
  assertPosixRemoteLayout(layout);
  const lock = quoteForPosixShellArg(layout.deployLockDir);
  const command = `${assertLeaseCommand(layout, leaseId, remoteNode)} && rm -rf ${lock}`;
  const result = await spawnAndWait(spawn, "ssh", buildSshArgs(profile).concat([command]), {
    profile,
    runtime,
    role: "deploy-lock-release",
    mutation: true,
  });
  if (result.code !== 0) {
    const err = Object.assign(
      new Error("Remote deployment lock release requires manual inspection"),
      {
        name: "TransportRecoveryError",
        code: "manual_lock_inspection_required",
        recoveryCode: "manual_lock_inspection_required",
        drainVerified: true,
      }
    );
    if (runtime && typeof runtime.invalidateManagedOperation === "function") {
      try {
        runtime.invalidateManagedOperation(err);
      } catch {}
    }
    throw err;
  }
  if (result.code === 0 && runtime && typeof runtime.setManagedLockStage === "function") {
    runtime.setManagedLockStage("before-acquire");
  }
  return result;
}

// ── Hermes preflight (C5 / C6) ──
//
// Runs inside the same read-only ownership preflight `node -e` script, so the
// Hermes target set is frozen before any mutation and the deploy never
// re-discovers homes mid-flight. The classification below is the same
// algorithm hooks/hermes-install.js re-runs immediately before it touches a
// directory — duplicated on purpose: the remote script has no module to
// require, and preflight must be able to fail closed on a foreign directory
// before the installer is ever shipped.
//
// hermesPresent is deliberately narrow (config.yaml or the venv CLI): an empty
// ~/.hermes left over from an uninstall is not a Hermes installation.
function buildHermesPreflightLines(layout) {
  assertPosixRemoteLayout(layout);
  const hermesHome = resolveRemoteHermesHome(layout);
  if (!hermesHome) {
    // Phase 1 scope: profile-isolated runtimes report the phase as not
    // applicable rather than guessing at a non-standard HERMES_HOME.
    return ["const hermesHome=null;", "const hermesPresent=false;", "const hermesTargets=[];"];
  }
  return [
    "const hpath=require('path');",
    `const hermesHome=${JSON.stringify(hermesHome)};`,
    "const hstat=p=>{try{return {st:fs.lstatSync(p)}}catch(e){return {err:(e&&e.code)||'EUNKNOWN'}}};",
    "const hread=p=>{try{return fs.readFileSync(p,'utf8')}catch{return null}};",
    "function hclassify(dir){",
    "const allowed=['plugin.yaml','__init__.py','logging_config.py','transport.py','process_ancestry.py','session_store.py','clawd-ssh-secure-v1','__pycache__'];",
    "const top=hstat(dir);",
    "if(top.err)return top.err==='ENOENT'?'absent':'foreign';",
    "if(top.st.isSymbolicLink())return 'symlink';",
    "if(!top.st.isDirectory())return 'foreign';",
    "let entries;try{entries=fs.readdirSync(dir)}catch{return 'foreign'}",
    "for(const n of entries){const s=hstat(hpath.join(dir,n));if(s.err)return 'foreign';if(allowed.includes(n)&&s.st.isSymbolicLink())return 'symlink'}",
    "if(entries.some(n=>!allowed.includes(n)))return 'foreign';",
    "const isFile=n=>{const s=hstat(hpath.join(dir,n));return !!(s.st&&s.st.isFile())};",
    "if(!isFile('plugin.yaml')||!isFile('__init__.py'))return 'foreign';",
    "if(entries.includes('__pycache__')){",
    "const cacheDir=hpath.join(dir,'__pycache__');const c=hstat(cacheDir);",
    "if(!c.st||!c.st.isDirectory())return 'foreign';",
    "let cached;try{cached=fs.readdirSync(cacheDir)}catch{return 'foreign'}",
    "for(const n of cached){const s=hstat(hpath.join(cacheDir,n));if(!s.st||!s.st.isFile()||!n.endsWith('.pyc'))return 'foreign'}}",
    "if(entries.includes('clawd-ssh-secure-v1')){",
    "const marker=hread(hpath.join(dir,'clawd-ssh-secure-v1'));",
    "return marker!==null&&marker.trim()==='clawd-ssh-secure-v1'?'managed':'foreign'}",
    "const yaml=hread(hpath.join(dir,'plugin.yaml'));const init=hread(hpath.join(dir,'__init__.py'));",
    "if(yaml===null||init===null)return 'foreign';",
    "if(!/^name:\\s*[\"']?clawd-on-desk[\"']?\\s*$/m.test(yaml))return 'foreign';",
    "if(!init.includes('CLAWD_SERVER_ID = \"clawd-on-desk\"'))return 'foreign';",
    "return 'legacy';",
    "}",
    "const hermesPresent=fs.existsSync(hpath.join(hermesHome,'config.yaml'))||fs.existsSync(hpath.join(hermesHome,'hermes-agent','venv','bin','hermes'));",
    "let hermesProfileHomes=[];",
    "try{const pdir=hpath.join(hermesHome,'profiles');hermesProfileHomes=fs.readdirSync(pdir,{withFileTypes:true}).filter(e=>e.isDirectory()&&fs.existsSync(hpath.join(pdir,e.name,'config.yaml'))).map(e=>hpath.join(pdir,e.name)).sort()}catch{}",
    "const hermesTargets=hermesPresent?[{home:hermesHome,kind:'root',plugin:hclassify(hpath.join(hermesHome,'plugins','clawd-on-desk'))}].concat(hermesProfileHomes.map(h=>({home:h,kind:'profile',plugin:hclassify(hpath.join(h,'plugins','clawd-on-desk'))}))):[];",
  ];
}

function buildClaudePermissionVerifyScript(layout) {
  assertPosixRemoteLayout(layout);
  const serverConfigPath = path.posix.join(layout.claudeHooksDir, "server-config.js");
  return [
    // Match the installer's ownership test instead of "the first URL containing
    // 127.0.0.1:". A third-party approval hook can also live on loopback and
    // be listed before Clawd's entry; a substring check would pick it up and
    // fail the nonce comparison. The uploaded server-config.js is the source
    // of truth, so loading it must fail closed.
    `const c=require(${JSON.stringify(serverConfigPath)});`,
    "if(typeof c.isManagedPermissionUrl!=='function')process.exit(1);",
    "const fs=require('fs');",
    `const s=JSON.parse(fs.readFileSync(${JSON.stringify(layout.claudeSettingsFile)},'utf8'));`,
    `const i=JSON.parse(fs.readFileSync(${JSON.stringify(layout.identityFile)},'utf8'));`,
    "const a=Array.isArray(s&&s.hooks&&s.hooks.PermissionRequest)?s.hooks.PermissionRequest:[];",
    "const flat=[];for(const e of a){if(e&&Array.isArray(e.hooks))flat.push(...e.hooks);else flat.push(e)}",
    "const ours=flat.find(h=>h&&h.type==='http'&&typeof h.url==='string'&&c.isManagedPermissionUrl(h.url));",
    "if(ours){const u=new URL(ours.url);const n=u.pathname==='/permission'?u.searchParams.get('nonce'):u.pathname.split('/').pop();if(n!==i.routingNonce)process.exit(1);console.log('managed')}else console.log('native')",
  ].join("");
}

function buildOwnershipPreflightScript({ profile, layout, installId }) {
  assertPosixRemoteLayout(layout);
  const expected = {
    installId,
    profileId: profile.id,
    runtimeKey: layout.runtimeKey,
    layoutVersion: layout.layoutVersion,
  };
  const tracePaths = [
    layout.secureMarkerFile,
    layout.hostPrefixFile,
    layout.monitorPidFile,
    ...(layout.legacyMonitorPidFile ? [layout.legacyMonitorPidFile] : []),
    path.posix.join(layout.claudeHooksDir, "server-config.js"),
  ];
  const configTracePaths = [
    layout.claudeSettingsFile,
    path.posix.join(layout.codexHome, "hooks.json"),
    path.posix.join(layout.copilotHome, "hooks", "hooks.json"),
    path.posix.join(layout.copilotHome, "settings.json"),
  ];
  const managedConfigMarkers = [
    "clawd-hook.js",
    "auto-start.js",
    "claude-statusline.js",
    "codex-hook.js",
    "copilot-hook.js",
  ];
  return [
    "const fs=require('fs');",
    `const identityPath=${JSON.stringify(layout.identityFile)};`,
    `const runtimePath=${JSON.stringify(path.posix.join(layout.clawdStateDir, "runtime.json"))};`,
    `const expected=${JSON.stringify(expected)};`,
    `const tracePaths=${JSON.stringify(tracePaths)};`,
    `const configTracePaths=${JSON.stringify(configTracePaths)};`,
    `const managedConfigMarkers=${JSON.stringify(managedConfigMarkers)};`,
    "let localClawdAlive=false;",
    "try{const r=JSON.parse(fs.readFileSync(runtimePath,'utf8'));if(Number.isInteger(r.ownerPid)&&r.ownerPid>0){try{process.kill(r.ownerPid,0);localClawdAlive=true}catch{}}}catch{}",
    `if(${JSON.stringify(layout.runtimeMode)}==='account-default'&&localClawdAlive){console.log(JSON.stringify({ok:false,reason:'local_clawd_conflict'}));process.exit(84)}`,
    "let identity=null;",
    "try{identity=JSON.parse(fs.readFileSync(identityPath,'utf8'))}catch(e){if(e&&e.code!=='ENOENT'){console.log(JSON.stringify({ok:false,reason:'identity_invalid'}));process.exit(82)}}",
    "if(identity){for(const k of Object.keys(expected)){if(identity[k]!==expected[k]){console.log(JSON.stringify({ok:false,reason:'ownership_conflict',field:k}));process.exit(83)}}}",
    "const traces=tracePaths.filter(p=>{try{return fs.existsSync(p)}catch{return true}});",
    "const configTraces=configTracePaths.filter(p=>{try{const raw=fs.readFileSync(p,'utf8');return managedConfigMarkers.some(m=>raw.includes(m))}catch(e){return e&&e.code!=='ENOENT'}});",
    ...buildHermesPreflightLines(layout),
    "console.log(JSON.stringify({ok:true,identity:!!identity,legacyTraces:traces.length,legacyConfigTraces:configTraces.length,legacyMonitorPresent:" +
      (layout.legacyMonitorPidFile
        ? `fs.existsSync(${JSON.stringify(layout.legacyMonitorPidFile)})`
        : "false") +
      ",claudePresent:fs.existsSync(" +
      JSON.stringify(layout.claudeConfigDir) +
      "),codexPresent:fs.existsSync(" +
      JSON.stringify(layout.codexHome) +
      "),copilotPresent:fs.existsSync(" +
      JSON.stringify(layout.copilotHome) +
      "),hermesHome:hermesHome,hermesPresent:hermesPresent,hermesTargets:hermesTargets}));",
  ].join("");
}

async function runOwnershipPreflight({ profile, layout, installId, remoteNode, spawn, runtime }) {
  const command = buildRemoteNodeEvalCommand(
    remoteNode,
    buildOwnershipPreflightScript({ profile, layout, installId })
  );
  const result = await spawnAndWait(spawn, "ssh", buildSshArgs(profile).concat([command]), {
    profile,
    runtime,
  });
  let detail = null;
  try {
    const lines = String(result.stdout || "")
      .trim()
      .split(/\r?\n/);
    detail = JSON.parse(lines[lines.length - 1]);
  } catch {}
  if (result.code === 0 && detail && detail.ok) return { ok: true, detail };
  const reason =
    detail && detail.reason
      ? detail.reason
      : result.code === 84
        ? "local_clawd_conflict"
        : "ownership_preflight_failed";
  return {
    ok: false,
    reason,
    message:
      reason === "local_clawd_conflict"
        ? "A live Clawd desktop is using this remote account's default configuration. Deployment is blocked."
        : reason === "ownership_conflict"
          ? "This remote runtime is owned by another Clawd installation or profile."
          : "Remote ownership could not be verified; no live files were changed.",
  };
}

function buildLegacyMonitorCleanupScript(layout) {
  assertPosixRemoteLayout(layout);
  if (!layout || layout.runtimeMode !== "account-default" || !layout.legacyMonitorPidFile) {
    throw new TypeError("legacy monitor cleanup is account-default only");
  }
  const expectedScript = path.posix.join(layout.claudeHooksDir, "codex-remote-monitor.js");
  return [
    "const fs=require('fs'),cp=require('child_process');",
    `const pidFile=${JSON.stringify(layout.legacyMonitorPidFile)};`,
    `const expected=${JSON.stringify(expectedScript)};`,
    "let raw;try{raw=fs.readFileSync(pidFile,'utf8').trim()}catch(e){if(e&&e.code==='ENOENT'){console.log(JSON.stringify({status:'absent'}));process.exit(0)}console.log(JSON.stringify({status:'unreadable'}));process.exit(0)}",
    "if(!/^[1-9]\\d*$/.test(raw)){console.log(JSON.stringify({status:'invalid-pid'}));process.exit(0)}",
    "const pid=Number(raw);let argv=[];let command='';",
    "try{argv=fs.readFileSync('/proc/'+pid+'/cmdline').toString('utf8').split('\\0').filter(Boolean)}catch{}",
    "if(!argv.length){try{command=cp.execFileSync('ps',['-p',String(pid),'-o','command='],{encoding:'utf8'}).trim()}catch{}}",
    "const escaped=expected.replace(/[.*+?^${}()|[\\]\\\\]/g,'\\\\$&');",
    "const matches=argv.includes(expected)||new RegExp('(?:^|[\\\\s\"\\\\\\'])'+escaped+'(?:$|[\\\\s\"\\\\\\'])').test(command);",
    "if(!matches){console.log(JSON.stringify({status:argv.length||command?'command-mismatch':'pid-not-running'}));process.exit(0)}",
    "try{process.kill(pid,'SIGTERM')}catch(e){console.log(JSON.stringify({status:'kill-failed'}));process.exit(87)}",
    "try{fs.unlinkSync(pidFile)}catch(e){if(!e||e.code!=='ENOENT')process.exit(87)}",
    "console.log(JSON.stringify({status:'stopped'}));",
  ].join("");
}

async function cleanupLegacyMonitor({ profile, layout, leaseId, remoteNode, spawn, runtime }) {
  if (layout.runtimeMode !== "account-default" || !layout.legacyMonitorPidFile) {
    return { ok: true, status: "not-applicable" };
  }
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        buildRemoteNodeEvalCommand(remoteNode, buildLegacyMonitorCleanupScript(layout))
      ),
    ]),
    { profile, runtime, role: "legacy-monitor-cleanup", mutation: true }
  );
  let detail = null;
  try {
    detail = JSON.parse(
      String(result.stdout || "")
        .trim()
        .split(/\r?\n/)
        .at(-1)
    );
  } catch {}
  return {
    ok: result.code === 0,
    status: detail && typeof detail.status === "string" ? detail.status : "inspection-failed",
    stderr: result.stderr,
  };
}

// Phase 1 scope: the standard `~/.hermes` root of an account-default layout.
// profile-isolated runtimes get null — the Hermes phase is not applicable
// there and no HERMES_HOME is exported to the remote installers.
function resolveRemoteHermesHome(layout) {
  assertPosixRemoteLayout(layout);
  if (!layout || layout.runtimeMode !== "account-default") return null;
  if (typeof layout.remoteHome !== "string" || !layout.remoteHome) return null;
  return path.posix.join(layout.remoteHome, ".hermes");
}

function buildRemoteInstallerEnv(layout, remotePermissionTransport = "path") {
  assertPosixRemoteLayout(layout);
  const hermesHome = resolveRemoteHermesHome(layout);
  return [
    `CLAUDE_CONFIG_DIR=${quoteForPosixShellArg(layout.claudeConfigDir)}`,
    `CODEX_HOME=${quoteForPosixShellArg(layout.codexHome)}`,
    `COPILOT_HOME=${quoteForPosixShellArg(layout.copilotHome)}`,
    "CLAWD_REMOTE=1",
    "CLAWD_SSH_REMOTE=1",
    `CLAWD_REMOTE_IDENTITY_PATH=${quoteForPosixShellArg(layout.identityFile)}`,
    `CLAWD_SSH_SECURE_MARKER_PATH=${quoteForPosixShellArg(layout.secureMarkerFile)}`,
    `CLAWD_HOST_PREFIX_PATH=${quoteForPosixShellArg(layout.hostPrefixFile)}`,
    `CLAWD_REMOTE_LAST_LOG_PATH=${quoteForPosixShellArg(layout.lastLogFile)}`,
    `CLAWD_STATUSLINE_SIDECAR_PATH=${quoteForPosixShellArg(layout.statuslineSidecarFile)}`,
    `CLAWD_REMOTE_PERMISSION_TRANSPORT=${quoteForPosixShellArg(
      remotePermissionTransport === "query" || remotePermissionTransport === "native"
        ? remotePermissionTransport
        : "path"
    )}`,
    ...(hermesHome ? [`HERMES_HOME=${quoteForPosixShellArg(hermesHome)}`] : []),
  ].join(" ");
}

function buildInstallerVerificationCommand(txnStep, layout, remoteNode) {
  assertPosixRemoteLayout(layout);
  const specs = {
    installClaude: {
      file: layout.claudeSettingsFile,
      commandFields: ["command"],
      commandMarkers: ["clawd-hook.js", layout.identityFile],
    },
    installCodex: {
      file: path.posix.join(layout.codexHome, "hooks.json"),
      commandFields: ["command"],
      commandMarkers: ["codex-hook.js", layout.identityFile, layout.codexHome],
    },
    installCopilot: {
      file: path.posix.join(layout.copilotHome, "hooks", "hooks.json"),
      commandFields: ["bash"],
      commandMarkers: ["copilot-hook.js", layout.identityFile, layout.copilotHome],
    },
  };
  const spec = specs[txnStep];
  if (!spec) throw new TypeError(`Unknown installer transaction step: ${String(txnStep)}`);
  const script = [
    "const fs=require('fs');",
    `const file=${JSON.stringify(spec.file)};`,
    `const commandFields=${JSON.stringify(spec.commandFields)};`,
    `const markers=${JSON.stringify(spec.commandMarkers)};`,
    "let raw;try{raw=fs.readFileSync(file,'utf8')}catch{process.exit(1)}",
    "let doc;try{doc=JSON.parse(raw)}catch{process.exit(2)}",
    "const commands=[];",
    "const walk=v=>{if(!v||typeof v!=='object')return;if(Array.isArray(v)){for(const x of v)walk(x);return}for(const [k,x] of Object.entries(v)){if(commandFields.includes(k)&&typeof x==='string')commands.push(x);else walk(x)}};",
    "walk(doc);",
    "const command=commands.find(value=>markers.every(marker=>value.includes(marker)));",
    "if(!command)process.exit(3);",
    "const commandTokens=command.trim().split(/\\s+/);",
    "const hasEnv=(name,value)=>[name+'='+value,name+\"='\"+value+\"'\",name+'=\"'+value+'\"'].some(token=>commandTokens.includes(token));",
    "if(!hasEnv('CLAWD_REMOTE','1')||!hasEnv('CLAWD_SSH_REMOTE','1'))process.exit(4);",
  ].join("");
  return buildRemoteNodeEvalCommand(remoteNode, script);
}

function buildMonitorVerificationCommand(layout, remoteNode) {
  assertPosixRemoteLayout(layout);
  const script = [
    "const fs=require('fs'),cp=require('child_process');",
    `const pidFile=${JSON.stringify(layout.monitorPidFile)};`,
    `const marker=${JSON.stringify(path.posix.join(layout.claudeHooksDir, "codex-remote-monitor.js"))};`,
    "let pid,stat;try{pid=Number(fs.readFileSync(pidFile,'utf8').trim());stat=fs.statSync(pidFile)}catch{process.exit(1)}",
    "if(!Number.isInteger(pid)||pid<=0)process.exit(2);",
    "try{process.kill(pid,0)}catch{process.exit(3)}",
    "const age=Date.now()-stat.mtimeMs;if(age< -5000||age>120000)process.exit(4);",
    "let command='';try{command=cp.execFileSync('ps',['-p',String(pid),'-o','command='],{encoding:'utf8'}).trim()}catch{process.exit(5)}",
    "if(!command.includes(marker))process.exit(6);",
  ].join("");
  return buildRemoteNodeEvalCommand(remoteNode, script);
}

module.exports = {
  INSTALL_ID_RE,
  LEASE_ID_RE,
  compactJson,
  assertLeaseCommand,
  fencedCommand,
  resolveRemoteHome,
  acquireDeployLock,
  releaseDeployLock,
  buildHermesPreflightLines,
  buildClaudePermissionVerifyScript,
  buildOwnershipPreflightScript,
  runOwnershipPreflight,
  buildLegacyMonitorCleanupScript,
  cleanupLegacyMonitor,
  resolveRemoteHermesHome,
  buildRemoteInstallerEnv,
  buildInstallerVerificationCommand,
  buildMonitorVerificationCommand,
};
