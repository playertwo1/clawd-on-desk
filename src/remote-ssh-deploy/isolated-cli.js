"use strict";

const path = require("path");

const { buildSshArgs } = require("../remote-ssh-runtime");
const { buildRemoteNodeEvalCommand } = require("../remote-ssh-node");
const { assertPosixRemoteLayout } = require("../remote-ssh-layout");
const { quoteForPosixShellArg } = require("../remote-ssh-quote");
const {
  HERMES_CLI_TIMEOUT_MS,
  HERMES_OUTER_TIMEOUT_BASE_MS,
  HERMES_OUTER_TIMEOUT_PER_TARGET_MS,
  HERMES_OUTER_TIMEOUT_MAX_MS,
  ISOLATED_CLI_MINIMUMS,
  WRAPPER_EVIDENCE_VERSION,
  spawnAndWait,
} = require("./shared");
const { compactJson, fencedCommand } = require("./posix-lease");

function parseCliVersion(text) {
  const match = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return match
    ? {
        raw: String(text || "")
          .trim()
          .slice(0, 160),
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
      }
    : null;
}

function versionAtLeast(version, minimum) {
  if (!version) return false;
  for (const key of ["major", "minor", "patch"]) {
    if (version[key] > minimum[key]) return true;
    if (version[key] < minimum[key]) return false;
  }
  return true;
}

async function probeRemoteCliCapabilities({
  profile,
  layout,
  remoteNode,
  spawn,
  runtime,
  minimums = ISOLATED_CLI_MINIMUMS,
}) {
  assertPosixRemoteLayout(layout);
  const script = [
    "const cp=require('child_process'),fs=require('fs'),p=require('path');",
    "const names=['claude','codex','copilot'];",
    `const roots=${JSON.stringify({
      claude: ["CLAUDE_CONFIG_DIR", layout.claudeConfigDir],
      codex: ["CODEX_HOME", layout.codexHome],
      copilot: ["COPILOT_HOME", layout.copilotHome],
    })};`,
    `const wrapperBin=${JSON.stringify(layout.binDir)};`,
    "const real=x=>{try{return fs.realpathSync(x)}catch{return p.resolve(x)}};",
    "const wrapperReal=real(wrapperBin);",
    "const searchPath=String(process.env.PATH||'').split(':').filter(x=>x&&real(x)!==wrapperReal).join(':');",
    "const out={};",
    "for(const name of names){",
    " let found='';for(const dir of searchPath.split(':')){const candidate=p.join(dir,name);try{fs.accessSync(candidate,fs.constants.X_OK);found=candidate;break}catch{}}",
    " if(!found||!found.startsWith('/')){out[name]={present:false};continue}",
    " const resolved=real(found);if(resolved===wrapperReal||resolved.startsWith(wrapperReal+p.sep)){out[name]={present:false};continue}",
    " const [envName,root]=roots[name];const env={...process.env,[envName]:root};",
    " let version='';try{version=cp.execFileSync(resolved,['--version'],{encoding:'utf8',timeout:10000,env}).trim().split(/\\r?\\n/)[0]}catch(e){version=String(e&&e.stdout||'').trim().split(/\\r?\\n/)[0]}",
    " out[name]={present:true,path:resolved,version:version.slice(0,160)};",
    "}",
    "console.log(JSON.stringify(out));",
  ].join("");
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([buildRemoteNodeEvalCommand(remoteNode, script)]),
    { profile, runtime }
  );
  if (result.code !== 0) return { ok: false, reason: "cli_probe_failed", stderr: result.stderr };
  let raw;
  try {
    raw = JSON.parse(
      String(result.stdout || "")
        .trim()
        .split(/\r?\n/)
        .at(-1)
    );
  } catch {
    return {
      ok: false,
      reason: "cli_probe_invalid",
      stderr: "Remote CLI probe returned invalid data",
    };
  }
  const capabilities = {};
  for (const name of ["claude", "codex", "copilot"]) {
    const entry = raw && raw[name];
    const validPath =
      entry &&
      entry.present === true &&
      typeof entry.path === "string" &&
      path.posix.isAbsolute(entry.path) &&
      // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in remote paths
      !/[\x00-\x1f\x7f]/.test(entry.path);
    const parsedVersion = validPath ? parseCliVersion(entry.version) : null;
    const minimum = minimums[name];
    capabilities[name] = validPath
      ? {
          present: true,
          executablePath: entry.path,
          version: parsedVersion ? parsedVersion.raw : String(entry.version || "").slice(0, 160),
          versionVerified: !!minimum && versionAtLeast(parsedVersion, minimum),
        }
      : { present: false, versionVerified: false };
  }
  return { ok: true, capabilities };
}

function buildWrapperEvidence(executablePath, envName, envValue) {
  return [WRAPPER_EVIDENCE_VERSION, envName, envValue, executablePath, ""].join("\n");
}

function buildIsolatedWrapper(layout, executablePath, envName, envValue, evidenceFile) {
  assertPosixRemoteLayout(layout);
  const evidenceTmp = `${evidenceFile}.tmp.$$`;
  const evidence = buildWrapperEvidence(executablePath, envName, envValue);
  return [
    "#!/bin/sh",
    "umask 077",
    `mkdir -p ${quoteForPosixShellArg(layout.wrapperEvidenceDir)} || exit 1`,
    `chmod 700 ${quoteForPosixShellArg(layout.wrapperEvidenceDir)} || exit 1`,
    `export ${envName}=${quoteForPosixShellArg(envValue)}`,
    `${quoteForPosixShellArg(executablePath)} "$@"`,
    "status=$?",
    'if [ "$status" -eq 0 ]; then',
    `  evidence_tmp=${quoteForPosixShellArg(evidenceTmp)}`,
    `  printf '%s' ${quoteForPosixShellArg(evidence)} > "$evidence_tmp" && chmod 600 "$evidence_tmp" && mv -f "$evidence_tmp" ${quoteForPosixShellArg(evidenceFile)} || { rm -f "$evidence_tmp"; exit 1; }`,
    "fi",
    'exit "$status"',
    "",
  ].join("\n");
}

async function writeIsolatedWrappers({
  profile,
  layout,
  capabilities,
  leaseId,
  remoteNode,
  spawn,
  runtime,
}) {
  const specs = [
    [
      "claude",
      layout.claudeWrapperFile,
      "CLAUDE_CONFIG_DIR",
      layout.claudeConfigDir,
      layout.claudeWrapperEvidenceFile,
    ],
    [
      "codex",
      layout.codexWrapperFile,
      "CODEX_HOME",
      layout.codexHome,
      layout.codexWrapperEvidenceFile,
    ],
    [
      "copilot",
      layout.copilotWrapperFile,
      "COPILOT_HOME",
      layout.copilotHome,
      layout.copilotWrapperEvidenceFile,
    ],
  ];
  const files = {};
  for (const [name, wrapperPath, envName, envValue, evidenceFile] of specs) {
    const capability = capabilities[name];
    if (!capability || !capability.present) continue;
    files[wrapperPath] = buildIsolatedWrapper(
      layout,
      capability.executablePath,
      envName,
      envValue,
      evidenceFile
    );
    capability.wrapperPath = wrapperPath;
  }
  const writer = [
    "const fs=require('fs'),p=require('path');",
    "const files=JSON.parse(fs.readFileSync(0,'utf8'));",
    "for(const [target,body] of Object.entries(files)){",
    " const tmp=target+'.tmp';fs.mkdirSync(p.dirname(target),{recursive:true,mode:0o700});",
    " fs.writeFileSync(tmp,body,{mode:0o700});fs.chmodSync(tmp,0o700);fs.renameSync(tmp,target);",
    " if(fs.readFileSync(target,'utf8')!==body||(fs.statSync(target).mode&0o777)!==0o700)process.exit(1);",
    "}",
  ].join("");
  const command = fencedCommand(
    layout,
    leaseId,
    remoteNode,
    buildRemoteNodeEvalCommand(remoteNode, writer)
  );
  const result = await spawnAndWait(spawn, "ssh", buildSshArgs(profile).concat([command]), {
    profile,
    stdin: compactJson(files),
    runtime,
    role: "isolated-wrapper-write",
    mutation: true,
  });
  return { ok: result.code === 0, stderr: result.stderr, files };
}

async function verifyIsolatedArtifacts({
  profile,
  layout,
  capabilities,
  leaseId,
  remoteNode,
  spawn,
  runtime,
}) {
  const script = [
    "const fs=require('fs'),p=require('path');",
    `const roots=${JSON.stringify({
      claude: {
        root: layout.claudeConfigDir,
        evidence: layout.claudeWrapperEvidenceFile,
        expectedEvidence:
          capabilities.claude && capabilities.claude.present
            ? buildWrapperEvidence(
                capabilities.claude.executablePath,
                "CLAUDE_CONFIG_DIR",
                layout.claudeConfigDir
              )
            : null,
      },
      codex: {
        root: layout.codexHome,
        evidence: layout.codexWrapperEvidenceFile,
        expectedEvidence:
          capabilities.codex && capabilities.codex.present
            ? buildWrapperEvidence(
                capabilities.codex.executablePath,
                "CODEX_HOME",
                layout.codexHome
              )
            : null,
      },
      copilot: {
        root: layout.copilotHome,
        evidence: layout.copilotWrapperEvidenceFile,
        expectedEvidence:
          capabilities.copilot && capabilities.copilot.present
            ? buildWrapperEvidence(
                capabilities.copilot.executablePath,
                "COPILOT_HOME",
                layout.copilotHome
              )
            : null,
      },
    })};`,
    "const exists=x=>{try{return fs.existsSync(x)}catch{return false}};",
    "const anySession=root=>{const todo=[p.join(root,'sessions')];while(todo.length){const d=todo.pop();let entries;try{entries=fs.readdirSync(d,{withFileTypes:true})}catch{continue}for(const e of entries){if(e.isFile())return true;if(e.isDirectory())todo.push(p.join(d,e.name))}}return false};",
    "const evidenceMatches=x=>{try{return typeof x.expectedEvidence==='string'&&fs.readFileSync(x.evidence,'utf8')===x.expectedEvidence}catch{return false}};",
    "const out={",
    " claude:{artifact:exists(p.join(roots.claude.root,'.claude.json'))||exists(p.join(roots.claude.root,'history.jsonl'))||exists(p.join(roots.claude.root,'projects')),wrapper:evidenceMatches(roots.claude)},",
    " codex:{artifact:exists(p.join(roots.codex.root,'auth.json'))||anySession(roots.codex.root),wrapper:evidenceMatches(roots.codex)},",
    " copilot:{artifact:exists(p.join(roots.copilot.root,'config.json'))||exists(p.join(roots.copilot.root,'session-state'))||exists(p.join(roots.copilot.root,'permissions.json')),wrapper:evidenceMatches(roots.copilot)}",
    "};console.log(JSON.stringify(out));",
  ].join("");
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, script)),
    ]),
    { profile, runtime }
  );
  let artifactMap = {};
  try {
    artifactMap = JSON.parse(
      String(result.stdout || "")
        .trim()
        .split(/\r?\n/)
        .at(-1)
    );
  } catch {}
  for (const name of ["claude", "codex", "copilot"]) {
    if (capabilities[name]) {
      capabilities[name].artifactVerified =
        artifactMap[name] && artifactMap[name].artifact === true;
      capabilities[name].wrapperInvoked = artifactMap[name] && artifactMap[name].wrapper === true;
    }
  }
  const applicable = Object.values(capabilities).filter((entry) => entry.present);
  return {
    ok: result.code === 0,
    active:
      applicable.length > 0 &&
      applicable.every(
        (entry) =>
          entry.versionVerified &&
          entry.artifactVerified &&
          entry.wrapperInvoked &&
          entry.wrapperPath
      ),
    capabilities,
  };
}

// Budget the outer fenced command by the frozen target count: each target can
// spend one enable call plus one enable-verification call at the per-profile
// CLI timeout, plus fixed per-target overhead. The maintainer's single-profile
// timing (0.559 s for `plugins list --json`) must not be generalized into a
// multi-profile budget, so this stays a worst case with a hard cap.
function hermesOuterTimeoutMs(targetCount) {
  return Math.min(
    HERMES_OUTER_TIMEOUT_MAX_MS,
    HERMES_OUTER_TIMEOUT_BASE_MS +
      targetCount * (2 * HERMES_CLI_TIMEOUT_MS + HERMES_OUTER_TIMEOUT_PER_TARGET_MS)
  );
}

// One progress line for the Hermes phase. Activation wording is the
// maintainer's: enabling a plugin takes effect on the next session, while a
// replaced module needs a gateway restart Clawd deliberately never performs.
function summarizeHermesTargets(targets) {
  const counts = new Map();
  for (const target of targets) {
    const action = target && target.action;
    if (!action) continue;
    counts.set(action, (counts.get(action) || 0) + 1);
  }
  const actions = [...counts].map(([action, count]) => `${action} ${count}`).join(", ");
  const restart = targets
    .filter((target) => target && target.activation === "restart-required")
    .map((target) => target.home);
  const activation = restart.length
    ? `gateway restart required for: ${restart.join(", ")}`
    : "effective on next session";
  return [actions, activation].filter(Boolean).join("; ");
}

// Windows programs use the deployment transport, including its mutation
// uncertainty fence. runWindowsOperation is intentionally not used here.

module.exports = {
  parseCliVersion,
  versionAtLeast,
  probeRemoteCliCapabilities,
  buildWrapperEvidence,
  buildIsolatedWrapper,
  writeIsolatedWrappers,
  verifyIsolatedArtifacts,
  hermesOuterTimeoutMs,
  summarizeHermesTargets,
};
