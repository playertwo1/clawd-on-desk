"use strict";

// DeepSeek Harness version contracts, verified artifact metadata, source hashing, and shared primitives.

const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { asarUnpackedPath, quotePowerShellSingleArg } = require("./json-utils");

const BRIDGE_PACKAGE_NAME = "@dsh-external/dsh-clawd-bridge";

const WEB_PROFILE_NAME = "web";

const DESKTOP_PROFILE_NAME = "desktop";

const DSH_PROFILE_NAMES = Object.freeze([WEB_PROFILE_NAME, DESKTOP_PROFILE_NAME]);

function physicalFileSystem() {
  try {
    // Electron's patched fs caches ASAR archives and keeps a handle open. The
    // physical probe must use original-fs so an updater can replace app.asar.
    return require("original-fs");
  } catch {
    return fs;
  }
}

// Per-profile inspection latch. Each profile's latch only fences its own
// startup sync, so a web and a desktop latch must never share a file.
const INSPECTION_LATCH_FILE = "inspection-required.json";

const DESKTOP_INSPECTION_LATCH_FILE = "inspection-required-desktop.json";

const DSH_RESTART_HINT =
  "DeepSeek Harness bridge verified on disk. Restart any running dsh web process to load this plugin generation.";

// The desktop app loads a newly added plugin while it runs, but a replaced
// same-name package does not hot-reload, so a plugin update (a generation
// change) needs a desktop restart.
const DSH_DESKTOP_RESTART_HINT =
  "DeepSeek Harness bridge verified on disk. The desktop app loads a newly added plugin while it runs; after a plugin update, restart the desktop app.";

const MANAGED_OWNER = "clawd-on-desk";

const MANIFEST_FILE = "clawd-manifest.json";

const MANIFEST_SCHEMA_VERSION = 1;

const BRIDGE_PROTOCOL_VERSION = 1;

// The one place that names concrete DSH releases. Each entry is the npm
// artifact this bridge was verified against by hand; newest first. New
// generations, markers, and manual npx fallbacks pick an artifact from here.
// The family table below is only the admission rule.
const VERIFIED_DSH_ARTIFACTS = Object.freeze([
  Object.freeze({
    version: "0.2.0-rc.2",
    artifact: "@deepseek-ai/dsh@0.2.0-rc.2",
    integrity:
      "sha512-EAJ3gPNcVt/uv8X19PMm9NkVhWgT7xXNMk0UKCVm+IQ5rpSQOcsMUa0HWlnYYVybKMsccjcRB21vVVsaXQ6IdA==",
  }),
  Object.freeze({
    version: "0.1.5-rc.3",
    artifact: "@deepseek-ai/dsh@0.1.5-rc.3",
    integrity:
      "sha512-c0W6Xqc4ChjFcCJkbzPeIxZQdnbKqe+QAcJzWGtogg0ZzsnZRcw3vopMyZ5oZU6E2fmyqGcyDR1sBeiCH4yHcg==",
  }),
  Object.freeze({
    version: "0.1.5-rc.1",
    artifact: "@deepseek-ai/dsh@0.1.5-rc.1",
    integrity:
      "sha512-rmNmzQCg3oIc1z8xH7izRSOuy1TNzq+/NILyfM+7e8DKOyV+yBtg47WEsqR2SiIe1ATec3L/rUa1YhIcfQ2XEg==",
  }),
  Object.freeze({
    version: "0.1.1-rc.2",
    artifact: "@deepseek-ai/dsh@0.1.1-rc.2",
    integrity:
      "sha512-UP1UIh6q3Gme/yXRn/QL2P8IsVlv8Shpg22TRJIZPsCRWLm4CBiA1MUvXmJAfsOEETBMLAl+xWPtFw6ICsN3wg==",
  }),
  Object.freeze({
    version: "0.1.0-rc.6",
    artifact: "@deepseek-ai/dsh@0.1.0-rc.6",
    integrity:
      "sha512-brpZfED7ieRa2PQ5tUxMhHrM1pb2CmKFVM/f6yMULBDMicahk+Z2OsHgTwTDnoiZm23Ftu9rQz0NN4pflaoJcg==",
  }),
]);

// Admission rule: a host version is supported when it parses strictly, its
// major.minor matches a family, and it is at or above the family's first
// verified version. Adding a new minor means verifying and listing at least
// one artifact for it, then adding a family. Preferred family first, so a
// fresh host-less install stages the first family's newest verified artifact.
const DSH_VERSION_FAMILIES = Object.freeze([
  Object.freeze({ family: "0.2", minVersion: "0.2.0-rc.2", range: ">=0.2.0-rc.2 <0.3.0-0" }),
  Object.freeze({ family: "0.1", minVersion: "0.1.0-rc.6", range: ">=0.1.0-rc.6 <0.2.0-0" }),
]);

// Exact-version contracts derived from the artifact list. They are the old
// "=<version>" shape, kept only to recognize markers written before families
// and to hash-verify those generations in place.
const HISTORICAL_DSH_CONTRACTS = Object.freeze(
  VERIFIED_DSH_ARTIFACTS.map((entry) =>
    Object.freeze({
      version: entry.version,
      supportedDshRange: `=${entry.version}`,
      verifiedDshArtifact: entry.artifact,
      verifiedDshArtifactIntegrity: entry.integrity,
    })
  )
);

const PREFERRED_DSH_FAMILY = DSH_VERSION_FAMILIES[0];

const PREFERRED_DSH_CONTRACT = dshTargetContract(PREFERRED_DSH_FAMILY, null);

// Backwards-compatible aliases. SUPPORTED_DSH_VERSION is the newest verified
// artifact, not the only supported version, and SUPPORTED_DSH_RANGE is the
// preferred family's range — a label, never a per-host decision. Use
// dshFamilyForVersion / dshContractForMarker for a specific host or marker.
const SUPPORTED_DSH_VERSION = VERIFIED_DSH_ARTIFACTS[0].version;

const SUPPORTED_DSH_RANGE = PREFERRED_DSH_FAMILY.range;

const VERIFIED_DSH_ARTIFACT = VERIFIED_DSH_ARTIFACTS[0].artifact;

const VERIFIED_DSH_ARTIFACT_INTEGRITY = VERIFIED_DSH_ARTIFACTS[0].integrity;

const SOURCE_AUDIT_BASELINE_COMMIT = "47f943859bef60e4160492346772ded9b24f765a";

// Remote entries print exactly one machine-readable line. The scheduled-task
// executor parses the same line, so the wire contract lives here once.
const DSH_RESULT_SENTINEL = "CLAWD_DSH_RESULT_V1=";

const DSH_RESULT_SCHEMA_VERSION = 1;

const DEFAULT_OPERATION_TIMEOUT_MS = 120000;

// plugin add/remove must outlast the upstream write lock, whose wait ceiling is
// 120s, so Clawd does not kill dsh while it is still queued for the lock.
const DSH_WRITE_TIMEOUT_MS = 300000;

const DSH_NPM_VERSION_TIMEOUT_MS = 5000;

// Electron cold starts are slower than a plain Node CLI.
const DSH_DESKTOP_VERSION_TIMEOUT_MS = 15000;

const DSH_WINDOWS_POWERSHELL_TIMEOUT_MS = 10000;

const MUTATION_LOCK_SCHEMA_VERSION = 2;

const MUTATION_LOCK_STALE_MULTIPLIER = 2;

const MAX_MUTATION_LOCK_OPERATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const MANUAL_GENERATION_REFERENCE_FILE = "manual-generation-reference.json";

const MANUAL_GENERATION_REFERENCE_SCHEMA_VERSION = 1;

const REPAIR_OPERATION_SCHEMA_VERSION = 1;

const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;

const POSIX_DISCOVERABLE_COMMANDS = new Set(["dsh", "pnpm"]);

const BRIDGE_SOURCE_FILES = Object.freeze([
  "package.json",
  "cordis.patch.yml",
  "lib/index.js",
  "lib/clawd-client.js",
  "lib/client.js",
]);

function parseDshInstallerResult(stdout, expectedOperation) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith(DSH_RESULT_SENTINEL));
  if (lines.length !== 1)
    return { ok: false, error: "installer did not return exactly one result sentinel" };
  let result;
  try {
    result = JSON.parse(lines[0].slice(DSH_RESULT_SENTINEL.length));
  } catch (err) {
    return { ok: false, error: `installer result is not valid JSON: ${err.message}` };
  }
  if (!result || result.schemaVersion !== DSH_RESULT_SCHEMA_VERSION) {
    return { ok: false, error: "unsupported installer result schema" };
  }
  if (!["ok", "skipped", "error"].includes(result.status)) {
    return { ok: false, error: "invalid installer result status" };
  }
  if (expectedOperation && result.operation !== expectedOperation) {
    return { ok: false, error: "installer returned the wrong operation" };
  }
  return { ok: true, result };
}

function resolveDshHome(env = process.env) {
  const override = env && typeof env.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
  return path.resolve(override || path.join(os.homedir(), ".dsh"));
}

function resolveDshProfileDir(dshHome, profile) {
  return path.join(dshHome, "profiles", normalizeDshProfileName(profile));
}

// Only web and desktop are real DSH profiles. Rejecting anything else keeps a
// caller-supplied name from steering reads and writes into an unexpected path.
function normalizeDshProfileName(profile) {
  const value = profile === undefined || profile === null ? WEB_PROFILE_NAME : profile;
  if (!DSH_PROFILE_NAMES.includes(value)) {
    throw new Error(`Unsupported DeepSeek Harness profile: ${String(profile)}`);
  }
  return value;
}

function realpathSyncCanonical(fsImpl, value) {
  return fsImpl.realpathSync.native
    ? fsImpl.realpathSync.native(value)
    : fsImpl.realpathSync(value);
}

function resolveCanonicalDshHome(options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  // A running mutation already chose this identity; never resolve it again if
  // an ancestor is replaced while the operation is in progress.
  if (options.canonicalDshHome) return pathApi.resolve(options.canonicalDshHome);
  const configured = options.dshHome || resolveDshHome(options.env);
  const resolved = pathApi.resolve(configured);
  // DSH may create its home during plugin add. Resolve an existing ancestor
  // now so its managed namespace stays the same before and after that step.
  return platform === process.platform ? resolveCanonicalLocalPath(resolved, options) : resolved;
}

// Resolve symlinks in the deepest existing ancestor while preserving any
// not-yet-created suffix. DSH homes and managed roots may be created below a
// temporary or relocated parent whose lexical path differs from its real path
// (for example macOS /tmp -> /private/tmp). Keeping the future suffix lets
// first install and later ownership inspection agree without weakening
// marker/hash checks.
function resolveCanonicalLocalPath(value, options = {}) {
  const platform = options.platform || process.platform;
  const resolved = path.resolve(value);
  if (platform !== process.platform) return resolved;
  const fsImpl = options.fs || fs;
  const suffix = [];
  let cursor = resolved;
  while (true) {
    try {
      const realpath = realpathSyncCanonical(fsImpl, cursor);
      return path.join(realpath, ...suffix);
    } catch {}
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function freezeDshOperationOptions(options = {}) {
  const canonicalDshHome = resolveCanonicalDshHome(options);
  return {
    ...options,
    canonicalDshHome,
    dshHome: canonicalDshHome,
    env: {
      ...(options.env || process.env),
      DSH_HOME: canonicalDshHome,
    },
  };
}

function quotePosixShellLiteral(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildManualDshCommand(argv, options = {}) {
  const platform = options.platform || process.platform;
  const dshHome = resolveCanonicalDshHome(options);
  if (platform === "win32") {
    return `$env:DSH_HOME=${quotePowerShellSingleArg(dshHome)}; & ${argv.map(quotePowerShellSingleArg).join(" ")}`;
  }
  return `DSH_HOME=${quotePosixShellLiteral(dshHome)} ${argv.map(quotePosixShellLiteral).join(" ")}`;
}

function resolveManagedRoot(options = {}) {
  if (typeof options.managedRoot === "string" && options.managedRoot.trim()) {
    return resolveCanonicalLocalPath(options.managedRoot, options);
  }
  const homeDir =
    typeof options.homeDir === "string" && options.homeDir.trim() ? options.homeDir : os.homedir();
  let canonicalDshHome = resolveCanonicalDshHome(options);
  if ((options.platform || process.platform) === "win32") {
    canonicalDshHome = canonicalDshHome.toLowerCase();
  }
  const homeNamespace = crypto
    .createHash("sha256")
    .update(canonicalDshHome.replace(/\\/g, "/"), "utf8")
    .digest("hex");
  return path.join(
    resolveCanonicalLocalPath(homeDir, options),
    ".clawd",
    "integrations",
    "deepseek-harness",
    "homes",
    homeNamespace
  );
}

function resolveBridgeSourceDir(baseDir = __dirname) {
  return asarUnpackedPath(path.resolve(baseDir, "dsh-clawd-bridge"));
}

async function exists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(filePath) {
  try {
    return (await fsp.stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

// Content hash of a file that may legitimately be absent. "absent" and
// "unreadable" stay distinct so a failed write can tell "the tool never touched
// it" from "we cannot prove it did not".
async function readFileStateHash(filePath) {
  try {
    const content = await fsp.readFile(filePath);
    return crypto.createHash("sha256").update(content).digest("hex");
  } catch (err) {
    if (err && err.code === "ENOENT") return "absent";
    return "unreadable";
  }
}

function expandShimCandidate(candidate, shim, platform) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const shimDir = pathApi.dirname(shim);
  let expanded = String(candidate || "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/%~?dp0%?/gi, `${shimDir}${pathApi.sep}`)
    .replace(/\$\{?basedir\}?/gi, shimDir)
    .replace(/\$PSScriptRoot/gi, shimDir);
  // Strip command syntax that may precede an unquoted path in a shim line.
  expanded = expanded.replace(/^(?:exec\s+)?(?:node(?:\.exe)?\s+|&\s*)/i, "").trim();
  if (!pathApi.isAbsolute(expanded)) expanded = pathApi.resolve(shimDir, expanded);
  return pathApi.normalize(expanded);
}

function extractDshBinCandidates(shim, raw, platform) {
  const candidates = [];
  const matches = String(raw || "").matchAll(
    /([^"'\r\n]*node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js)/gi
  );
  for (const match of matches) {
    const expanded = expandShimCandidate(match[1], shim, platform);
    if (expanded) candidates.push(expanded);
  }
  return [...new Set(candidates)];
}

// Pick the whole version token out of raw command output. Only a line that is
// exactly "<token>" or "dsh <token>", with a token that starts with a digit,
// counts. Several candidates (or none) mean the version is unknown, and an
// invalid token is never trimmed down to a valid prefix.
function extractDshVersionToken(rawOutput) {
  const candidates = [];
  for (const rawLine of String(rawOutput || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(?:dsh\s+)?(\S+)$/);
    if (!match || !/^\d/.test(match[1])) continue;
    candidates.push(match[1]);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

// Strict SemVer core parser. Build metadata is rejected on purpose: the
// verified artifacts never carried it, and accepting it would widen the input
// space without evidence. Numeric segments stay strings so large integers
// keep their full precision during comparison.
function parseStrictDshVersion(token) {
  const match = String(token || "").match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
  );
  if (!match) return null;
  const [, major, minor, patch] = match;
  for (const segment of [major, minor, patch]) {
    if (segment.length > 1 && segment[0] === "0") return null;
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  for (const identifier of prerelease) {
    if (/^\d+$/.test(identifier) && identifier.length > 1 && identifier[0] === "0") return null;
  }
  return { major, minor, patch, prerelease };
}

function parseDshVersion(value) {
  const token = extractDshVersionToken(value);
  return token && parseStrictDshVersion(token) ? token : null;
}

function compareDshNumericIdentifiers(left, right) {
  if (left.length !== right.length) return left.length > right.length ? 1 : -1;
  if (left === right) return 0;
  return left > right ? 1 : -1;
}

// SemVer precedence. Numeric identifiers are compared as digit strings (length
// first, then lexicographically) so values above Number.MAX_SAFE_INTEGER do
// not collapse to the same Number.
function compareDshVersions(left, right) {
  const a = parseStrictDshVersion(left);
  const b = parseStrictDshVersion(right);
  if (!a || !b) return null;
  for (const key of ["major", "minor", "patch"]) {
    const order = compareDshNumericIdentifiers(a[key], b[key]);
    if (order !== 0) return order;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const shared = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < shared; index += 1) {
    const leftIdentifier = a.prerelease[index];
    const rightIdentifier = b.prerelease[index];
    const leftNumeric = /^\d+$/.test(leftIdentifier);
    const rightNumeric = /^\d+$/.test(rightIdentifier);
    if (leftNumeric && rightNumeric) {
      const order = compareDshNumericIdentifiers(leftIdentifier, rightIdentifier);
      if (order !== 0) return order;
    } else if (leftNumeric) {
      return -1;
    } else if (rightNumeric) {
      return 1;
    } else if (leftIdentifier !== rightIdentifier) {
      return leftIdentifier > rightIdentifier ? 1 : -1;
    }
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length > b.prerelease.length ? 1 : -1;
}

function dshFamilyForRange(range) {
  return DSH_VERSION_FAMILIES.find((family) => family.range === range) || null;
}

function dshFamilyForVersion(version) {
  const parsed = parseStrictDshVersion(version);
  if (!parsed) return null;
  const family = DSH_VERSION_FAMILIES.find(
    (candidate) => candidate.family === `${parsed.major}.${parsed.minor}`
  );
  if (!family) return null;
  return compareDshVersions(version, family.minVersion) >= 0 ? family : null;
}

function isSupportedDshVersion(version) {
  return dshFamilyForVersion(version) !== null;
}

// Only the pre-family exact contracts are listed here. This is not the
// admission rule; use dshFamilyForVersion to decide whether a host is admitted.
function dshContractForVersion(version) {
  return HISTORICAL_DSH_CONTRACTS.find((contract) => contract.version === version) || null;
}

function supportedDshRangeLabel() {
  return DSH_VERSION_FAMILIES.map((family) => family.range).join(" or ");
}

// The hash contract answers "which range should verify this installed
// generation". A family marker uses its family range; a pre-family marker uses
// its old exact range. Anything else is unlisted and returns null.
function dshContractForMarker(marker) {
  if (
    !marker ||
    typeof marker.installedDshVersion !== "string" ||
    typeof marker.supportedDshRange !== "string"
  )
    return null;
  const family = dshFamilyForRange(marker.supportedDshRange);
  if (family) {
    const markerFamily = dshFamilyForVersion(marker.installedDshVersion);
    if (!markerFamily || markerFamily.family !== family.family) return null;
    return { family: family.family, supportedDshRange: family.range };
  }
  const historical = HISTORICAL_DSH_CONTRACTS.find(
    (contract) => contract.supportedDshRange === marker.supportedDshRange
  );
  if (historical && historical.version === marker.installedDshVersion) return historical;
  return null;
}

// A stable identity for a marker during lock re-verification: its hash
// contract plus the exact version it was staged for.
function dshMarkerIdentity(marker) {
  const contract = dshContractForMarker(marker);
  if (!contract || !marker) return null;
  return `${contract.supportedDshRange}\0${marker.installedDshVersion}`;
}

function verifiedArtifactsForFamily(family) {
  return VERIFIED_DSH_ARTIFACTS.filter((entry) => dshFamilyForVersion(entry.version) === family);
}

// Manual npx commands and staged generations pin an artifact. A marker's own
// version wins when it was verified; otherwise the family's newest verified
// artifact is the closest available stand-in.
function selectDshArtifact(family, markerVersion) {
  const artifacts = verifiedArtifactsForFamily(family);
  if (markerVersion) {
    const exact = artifacts.find((entry) => entry.version === markerVersion);
    if (exact) return exact;
  }
  return artifacts[0] || null;
}

// The target contract describes the generation Clawd is about to write. Its
// identity is the family range, so hosts in the same family share one
// generation regardless of the exact host version.
function dshTargetContract(family, installedVersion) {
  if (!family) return null;
  const artifact = selectDshArtifact(
    family,
    typeof installedVersion === "string" ? installedVersion : null
  );
  if (!artifact) return null;
  return {
    family: family.family,
    // The selected artifact's version, not the detected host version. Markers
    // written from this contract stay inside the family its range describes.
    artifactVersion: artifact.version,
    supportedDshRange: family.range,
    verifiedDshArtifact: artifact.artifact,
    verifiedDshArtifactIntegrity: artifact.integrity,
  };
}

function packagePath(root, packageName) {
  return path.join(root, "node_modules", ...packageName.split("/"), "package.json");
}

function managedProfileRemovalResidueLocation(options = {}) {
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profileDir = resolveDshProfileDir(dshHome, options.profile);
  const linkDir = path.dirname(packagePath(profileDir, BRIDGE_PACKAGE_NAME));
  return {
    dir: path.dirname(linkDir),
    prefix: `${path.basename(linkDir)}.clawd-removing-`,
  };
}

function managedProfileRemovalResidueResult(health) {
  return {
    status: "error",
    reason: "inspection-required",
    healthReason: "profile-removal-residue",
    residuePath: health.residuePath,
    residuePaths: health.residuePaths,
    message:
      "A previous DeepSeek Harness profile-link cleanup was interrupted; inspect the exact residue path before retrying",
    manualInspectionRequired: true,
  };
}

function digestBridgeFiles(files, contract = PREFERRED_DSH_CONTRACT) {
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(file.relativePath);
    hash.update("\0");
    hash.update(file.content);
    hash.update("\0");
  }
  hash.update(`protocol:${BRIDGE_PROTOCOL_VERSION}\0`);
  hash.update(`dsh:${contract.supportedDshRange}\0`);
  return hash.digest("hex");
}

// `lib/client.js` (the browser half that switches sessions) was added after the
// first managed generations shipped. Those installs have no such file, and their
// ownership marker hashed only the files that existed then. Treating an absent
// optional file as corruption would report every pre-existing install as
// unverifiable and block the very upgrade that adds it.
const OPTIONAL_BRIDGE_FILES = Object.freeze(new Set(["lib/client.js"]));

async function hashBridgeDirectory(packageDir, contract = PREFERRED_DSH_CONTRACT) {
  try {
    const files = [];
    for (const relativePath of BRIDGE_SOURCE_FILES) {
      const filePath = path.join(packageDir, ...relativePath.split("/"));
      let stat;
      try {
        stat = await fsp.lstat(filePath);
      } catch (err) {
        if (OPTIONAL_BRIDGE_FILES.has(relativePath) && err && err.code === "ENOENT") continue;
        return null;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      files.push({ relativePath, content: await fsp.readFile(filePath) });
    }
    return digestBridgeFiles(files, contract);
  } catch {
    return null;
  }
}

function hashBridgeDirectorySync(fsImpl, packageDir, contract = PREFERRED_DSH_CONTRACT) {
  try {
    const files = [];
    for (const relativePath of BRIDGE_SOURCE_FILES) {
      const filePath = path.join(packageDir, ...relativePath.split("/"));
      let stat;
      try {
        stat =
          typeof fsImpl.lstatSync === "function"
            ? fsImpl.lstatSync(filePath)
            : fsImpl.statSync(filePath);
      } catch (err) {
        if (OPTIONAL_BRIDGE_FILES.has(relativePath) && err && err.code === "ENOENT") continue;
        return null;
      }
      if (!stat.isFile() || (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()))
        return null;
      files.push({ relativePath, content: fsImpl.readFileSync(filePath) });
    }
    return digestBridgeFiles(files, contract);
  } catch {
    return null;
  }
}

// Hash the current bridge source once per contract identity so health checks
// can compare an installed marker against the source hash for the range it was
// staged for (never against another range's hash).
function computeExpectedSourceHashesSync(fsImpl, sourceDir) {
  try {
    const files = [];
    for (const relativePath of BRIDGE_SOURCE_FILES) {
      const filePath = path.join(sourceDir, ...relativePath.split("/"));
      const stat =
        typeof fsImpl.lstatSync === "function"
          ? fsImpl.lstatSync(filePath)
          : fsImpl.statSync(filePath);
      if (!stat.isFile() || (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()))
        return null;
      files.push({ relativePath, content: fsImpl.readFileSync(filePath) });
    }
    const hashes = {};
    for (const family of DSH_VERSION_FAMILIES) {
      hashes[family.range] = digestBridgeFiles(files, { supportedDshRange: family.range });
    }
    for (const contract of HISTORICAL_DSH_CONTRACTS) {
      hashes[contract.supportedDshRange] = digestBridgeFiles(files, contract);
    }
    return hashes;
  } catch {
    return null;
  }
}

function dependencySourcePath(spec, profileDir, platform = process.platform) {
  if (typeof spec !== "string" || !spec.trim()) return null;
  const match = spec.trim().match(/^(?:file|link):(.*)$/i);
  if (!match || !match[1]) return null;
  let value = match[1];
  try {
    value = decodeURIComponent(value);
  } catch {}
  if (platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1);
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  return pathApi.resolve(profileDir, value);
}

async function inspectResolvedPackage(packageManifestPath, anchor) {
  if (!packageManifestPath || !(await exists(packageManifestPath))) return null;
  let realManifestPath;
  try {
    realManifestPath = await fsp.realpath(packageManifestPath);
  } catch {
    realManifestPath = packageManifestPath;
  }
  const packageManifest = await readJson(realManifestPath);
  const packageDir = path.dirname(realManifestPath);
  const clawdManifest = await readJson(path.join(packageDir, MANIFEST_FILE));
  const markerContract = dshContractForMarker(clawdManifest);
  const actualBundleHash = await hashBridgeDirectory(
    packageDir,
    markerContract || PREFERRED_DSH_CONTRACT
  );
  return { anchor, packageDir, packageManifest, clawdManifest, actualBundleHash };
}

function readJsonSync(fsImpl, filePath) {
  try {
    let raw = fsImpl.readFileSync(filePath, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// One strict interpretation of a latch file body, shared by the sync/async
// readers and the evidence classifier so they cannot drift. Returns the parsed
// record only when it is a valid Clawd-owned latch, else null.
function parseInspectionLatch(raw) {
  let text = raw;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return parsed && parsed.owner === MANAGED_OWNER && parsed.schemaVersion === 1 ? parsed : null;
}

function inspectResolvedPackageSync(fsImpl, packageManifestPath, anchor) {
  try {
    if (!fsImpl.statSync(packageManifestPath).isFile()) return null;
  } catch {
    return null;
  }
  let realManifestPath = packageManifestPath;
  try {
    realManifestPath = realpathSyncCanonical(fsImpl, packageManifestPath);
  } catch {}
  const packageManifest = readJsonSync(fsImpl, realManifestPath);
  const packageDir = path.dirname(realManifestPath);
  const clawdManifest = readJsonSync(fsImpl, path.join(packageDir, MANIFEST_FILE));
  const markerContract = dshContractForMarker(clawdManifest);
  const actualBundleHash = hashBridgeDirectorySync(
    fsImpl,
    packageDir,
    markerContract || PREFERRED_DSH_CONTRACT
  );
  return { anchor, packageDir, packageManifest, clawdManifest, actualBundleHash };
}

function dshCommandPathsSync(options = {}) {
  const fsImpl = options.fs || fs;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const pathValue =
    typeof env.PATH === "string" && env.PATH.trim()
      ? env.PATH
      : typeof env.Path === "string"
        ? env.Path
        : "";
  const names = platform === "win32" ? ["dsh", "dsh.cmd", "dsh.ps1", "dsh.exe"] : ["dsh"];
  const separator = platform === "win32" ? ";" : ":";
  const results = [];
  for (const entry of pathValue
    .split(separator)
    .map((value) => value.trim())
    .filter(Boolean)) {
    for (const name of names) {
      const candidate = pathApi.join(entry, name);
      try {
        if (fsImpl.statSync(candidate).isFile()) results.push(candidate);
      } catch {}
    }
  }
  return [...new Set(results)];
}

function resolveDshInstallRootSync(options = {}) {
  const fsImpl = options.fs || fs;
  const platform = options.platform || process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  for (const shim of dshCommandPathsSync(options)) {
    let realShim = shim;
    try {
      realShim = realpathSyncCanonical(fsImpl, shim);
    } catch {}
    const normalized = realShim.replace(/\\/g, "/");
    if (normalized.endsWith("/lib/bin.js")) return pathApi.dirname(pathApi.dirname(realShim));
    const candidates = [
      pathApi.join(pathApi.dirname(shim), "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
    ];
    if (!/\.exe$/i.test(shim)) {
      try {
        const stat = fsImpl.statSync(shim);
        if (stat.isFile() && stat.size <= 256 * 1024) {
          candidates.push(
            ...extractDshBinCandidates(shim, fsImpl.readFileSync(shim, "utf8"), platform)
          );
        }
      } catch {}
    }
    for (const binJs of candidates) {
      try {
        if (fsImpl.statSync(binJs).isFile()) return pathApi.dirname(pathApi.dirname(binJs));
      } catch {}
    }
  }
  return null;
}

function isMarkerOwned(record) {
  const marker = record && record.clawdManifest;
  return !!(
    record &&
    record.packageManifest &&
    record.packageManifest.name === BRIDGE_PACKAGE_NAME &&
    marker &&
    marker.owner === MANAGED_OWNER &&
    marker.schemaVersion === MANIFEST_SCHEMA_VERSION &&
    marker.protocolVersion === BRIDGE_PROTOCOL_VERSION &&
    typeof marker.bundleHash === "string" &&
    marker.bundleHash
  );
}

function isIntactManaged(record) {
  return (
    isMarkerOwned(record) &&
    typeof record.actualBundleHash === "string" &&
    record.actualBundleHash === record.clawdManifest.bundleHash
  );
}

function isManagedGenerationRecord(record, managedRoot, options = {}) {
  if (!isIntactManaged(record) || !managedRoot) return false;
  const platform = options.platform || process.platform;
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  // Canonicalize only the namespace root. Following a symlink at the generation
  // leaf would let a marker-looking package outside the managed namespace claim
  // ownership. inspectResolvedPackage* already realpaths record.packageDir, so
  // a leaf that escapes the canonical root must stay a mismatch.
  const expected = path.join(
    resolveCanonicalLocalPath(managedRoot, options),
    "generations",
    record.clawdManifest.bundleHash
  );
  return normalize(record.packageDir) === normalize(expected);
}

async function readSourceBundle(options = {}) {
  const contract =
    options.contract ||
    dshTargetContract(dshFamilyForVersion(options.dshVersion), options.dshVersion) ||
    PREFERRED_DSH_CONTRACT;
  const sourceDir = options.sourceDir || resolveBridgeSourceDir(options.baseDir);
  const files = [];
  for (const relativePath of BRIDGE_SOURCE_FILES) {
    const filePath = path.join(sourceDir, ...relativePath.split("/"));
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`DSH bridge source must be a regular file: ${filePath}`);
    }
    files.push({ relativePath, content: await fsp.readFile(filePath) });
  }
  return { sourceDir, files, bundleHash: digestBridgeFiles(files, contract), contract };
}

async function sourceClawdVersion(options = {}) {
  if (typeof options.clawdVersion === "string" && options.clawdVersion.trim()) {
    return options.clawdVersion.trim();
  }
  const packageManifest = await readJson(path.join(__dirname, "..", "package.json"));
  return packageManifest && typeof packageManifest.version === "string"
    ? packageManifest.version
    : "0.0.0";
}

function inspectionLatchPath(options = {}) {
  const profile = normalizeDshProfileName(options.profile);
  const fileName =
    profile === DESKTOP_PROFILE_NAME ? DESKTOP_INSPECTION_LATCH_FILE : INSPECTION_LATCH_FILE;
  return path.join(resolveManagedRoot(options), fileName);
}

// Per-profile two-step repair operation record. Its shape and ownership checks
// mirror the inspection latch and manual reference files.
function repairOperationPath(options = {}) {
  const profile = normalizeDshProfileName(options.profile);
  return path.join(resolveManagedRoot(options), `repair-operation-${profile}.json`);
}

function isValidRepairOperation(record) {
  return !!(
    record &&
    record.owner === MANAGED_OWNER &&
    record.schemaVersion === REPAIR_OPERATION_SCHEMA_VERSION &&
    typeof record.profile === "string" &&
    (record.state === "remove-pending" || record.state === "removed-add-pending") &&
    typeof record.targetBundleHash === "string" &&
    /^[a-f0-9]{64}$/.test(record.targetBundleHash) &&
    typeof record.targetGenerationDir === "string" &&
    record.targetGenerationDir &&
    typeof record.hostVersion === "string" &&
    (record.carrierKind === "npm" || record.carrierKind === "desktop") &&
    typeof record.createdAt === "string" &&
    Number.isFinite(Date.parse(record.createdAt)) &&
    typeof record.updatedAt === "string" &&
    Number.isFinite(Date.parse(record.updatedAt))
  );
}

function manualGenerationReferencePath(options = {}) {
  return path.join(resolveManagedRoot(options), MANUAL_GENERATION_REFERENCE_FILE);
}

function isValidManualGenerationReference(reference) {
  return !!(
    reference &&
    reference.owner === MANAGED_OWNER &&
    reference.schemaVersion === MANUAL_GENERATION_REFERENCE_SCHEMA_VERSION &&
    reference.packageName === BRIDGE_PACKAGE_NAME &&
    typeof reference.bundleHash === "string" &&
    /^[a-f0-9]{64}$/.test(reference.bundleHash) &&
    reference.reason === "manual-npx-add" &&
    typeof reference.createdAt === "string" &&
    Number.isFinite(Date.parse(reference.createdAt))
  );
}

function sameManualGenerationReference(left, right) {
  return (
    isValidManualGenerationReference(left) &&
    isValidManualGenerationReference(right) &&
    left.owner === right.owner &&
    left.schemaVersion === right.schemaVersion &&
    left.packageName === right.packageName &&
    left.bundleHash === right.bundleHash &&
    left.reason === right.reason &&
    left.createdAt === right.createdAt
  );
}

function manualGenerationReferenceError(reference, options = {}) {
  const filePath =
    reference && reference.referencePath
      ? reference.referencePath
      : manualGenerationReferencePath(options);
  const err = new Error(
    `DeepSeek Harness manual generation reference is invalid; manual inspection required: ${filePath}`
  );
  err.code = "DSH_MANUAL_GENERATION_REFERENCE_INVALID";
  err.referencePath = filePath;
  return err;
}

function manualGenerationReferenceResult(reference, options = {}) {
  const err = manualGenerationReferenceError(reference, options);
  return {
    status: "error",
    reason: "manual-generation-reference-invalid",
    message: err.message,
    referencePath: err.referencePath,
    manualInspectionRequired: true,
  };
}

function inspectionLatchResult(latch) {
  return {
    status: "error",
    reason: "inspection-required",
    message:
      latch && latch.invalid
        ? "The DeepSeek Harness inspection latch is invalid; inspect the managed integration before retrying"
        : "A previous DeepSeek Harness plugin mutation had an unknown result; use explicit Repair or Uninstall after inspecting the profile",
    manualInspectionRequired: true,
  };
}

// Startup sync reports a plugin the user disabled in DSH instead of re-adding
// it; that decision is independent of Clawd's version and the target hash.
function pluginDisabledInDshResult(health) {
  return {
    status: "error",
    reason: "plugin-disabled-in-dsh",
    healthReason: (health && health.status) || null,
    message:
      "The DeepSeek Harness plugin is disabled in DSH (dependency present, bundle entry missing); startup sync only reports it",
  };
}

function dshSuccessMessage(profile) {
  return profile === DESKTOP_PROFILE_NAME ? DSH_DESKTOP_RESTART_HINT : DSH_RESTART_HINT;
}

function dshCleanupPausedWarning(cleanup) {
  return cleanup && cleanup.paused
    ? `old plugin files were kept because the shared cleanup is paused (${cleanup.reason})`
    : null;
}

function repairRecordResult(record, scoped) {
  return {
    status: "error",
    reason:
      record && record.reason === "repair-record-unreadable"
        ? "repair-record-unreadable"
        : "repair-record-invalid",
    message:
      "The DeepSeek Harness repair operation record cannot be used; manual inspection is required",
    repairPath: (record && record.repairPath) || repairOperationPath(scoped),
    manualInspectionRequired: true,
  };
}

function repairNeedsInspectionResult(scoped, detail) {
  return {
    status: "error",
    reason: "repair-needs-inspection",
    message:
      "DeepSeek Harness repair state is unclear or a foreign package is present; manual inspection is required",
    detail: detail || null,
    repairPath: repairOperationPath(scoped),
    manualInspectionRequired: true,
  };
}

function isUnknownCommandResult(result) {
  return !!(result && (result.timedOut || result.signal || result.outputLimited));
}

function sameResolvedPath(left, right, platform = process.platform) {
  if (!left || !right) return false;
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function healthFingerprint(health) {
  if (!health) return "missing";
  return JSON.stringify({
    status: health.status,
    dependencySpec: health.dependencySpec || null,
    dependencyPresent: health.dependencyPresent === true,
    bundlePresent: health.bundlePresent === true,
    markerHash: (health.marker && health.marker.bundleHash) || null,
    resolvedAnchor: (health.resolved && health.resolved.anchor) || null,
  });
}

function compareVersions(left, right) {
  const parse = (value) =>
    String(value || "")
      .match(/^(\d+)\.(\d+)\.(\d+)/)
      ?.slice(1)
      .map(Number) || null;
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function isPathWithin(candidate, parent) {
  const normalizedCandidate = path.resolve(candidate);
  const normalizedParent = path.resolve(parent);
  return (
    normalizedCandidate === normalizedParent ||
    normalizedCandidate.startsWith(`${normalizedParent}${path.sep}`)
  );
}

function dshDiagnoseMessage(target) {
  const profile = target && target.profile ? target.profile : "dsh";
  return `DeepSeek Harness ${profile} target requires manual attention (${(target && target.reason) || "unknown"})`;
}

function dshOutcome(result) {
  if (!result) return "not-applicable";
  if (result.status === "ok") return "success";
  if (result.status === "skipped") return "not-applicable";
  return "failed";
}

function dshFailureWarning(entry) {
  const message = entry.result
    ? entry.result.message || entry.result.reason || "failed"
    : dshDiagnoseMessage(entry.target);
  return `${entry.profile}: ${message}`;
}

// The settings whitelist keeps these top-level fields; copy the first failing
// target's fields verbatim (or synthesize them for a diagnose target).
function dshErrorFields(result, entry) {
  if (!result) {
    return { reason: entry.reason || "diagnose", message: dshDiagnoseMessage(entry.target) };
  }
  const out = {};
  for (const key of [
    "reason",
    "message",
    "manualCommand",
    "detectedVersion",
    "expectedVersion",
    "supportedRange",
    "healthReason",
    "cleanupReason",
    "residuePath",
    "residuePaths",
    "referencePath",
    "lockPath",
    "targetReason",
    "manualInspectionRequired",
    "manualGenerationReferenced",
  ]) {
    if (result[key] !== undefined) out[key] = result[key];
  }
  return out;
}

function dshTargetsMap(entries) {
  const map = {};
  for (const entry of entries) {
    map[entry.profile] = {
      role: entry.role,
      reason: entry.reason === undefined ? null : entry.reason,
      result: entry.result || null,
      ...(entry.registrationAfter ? { registrationAfter: entry.registrationAfter } : {}),
    };
  }
  return map;
}

function dshOwnershipFailureResult(target, profile, kind) {
  if (kind === "uninstall") {
    return {
      status: "error",
      reason: "ownership-not-proven",
      message: "Refusing to remove a DSH plugin whose Clawd ownership is not fully verified",
    };
  }
  const status = target.health && target.health.status;
  const message =
    status === "generation-integrity-failed"
      ? "The managed DSH bridge bytes no longer match their ownership marker; manual inspection is required"
      : status === "profile-corrupt"
        ? `The DeepSeek Harness ${profile} profile manifest is unreadable; Clawd will not rewrite it automatically`
        : "A foreign or conflicting DSH plugin uses the Clawd package name";
  return {
    status: "error",
    reason: status || "ownership-not-proven",
    message,
    manualInspectionRequired: true,
  };
}

function dshUnsupportedVersionResult(target, profile, kind) {
  const detected =
    (target.carrier && target.carrier.version) ||
    (target.health && target.health.detectedDshVersion) ||
    (target.discovery && target.discovery.staticVersion) ||
    null;
  if (kind === "uninstall") {
    return {
      status: "error",
      reason: "version-unsupported",
      message: `DeepSeek Harness ${detected || "unknown"} is unsupported; refusing to mutate it with a removal contract for an unlisted version (supported: ${supportedDshRangeLabel()})`,
      detectedVersion: detected,
      supportedRange: supportedDshRangeLabel(),
      manualInspectionRequired: true,
    };
  }
  return {
    status: "error",
    reason: "version-unsupported",
    message: `DeepSeek Harness ${detected || "unknown"} is unsupported; this bridge supports ${supportedDshRangeLabel()}`,
    detectedVersion: detected,
    supportedRange: supportedDshRangeLabel(),
  };
}

// A disk-only registration conclusion for one profile. Reuses the role table's
// evidence so it stays consistent with Doctor/roles.
function dshRegistrationAfterFromTarget(target) {
  if (!target || target.role === "not-applicable") return "removed";
  const evidence = target.evidence || {};
  const registration = evidence.registration || "unknown";
  const residue = evidence.residue || "none";
  const latch = evidence.latch || "none";
  if (registration === "owned") return "present";
  if (registration === "none" && residue === "none" && latch === "none") return "removed";
  return "unknown";
}

function summarizeDshInstallResults(entries) {
  const successes = entries.filter((entry) => dshOutcome(entry.result) === "success");
  const failures = entries.filter((entry) => dshOutcome(entry.result) === "failed");
  const targets = dshTargetsMap(entries);
  if (successes.length) {
    const warnings = failures.map(dshFailureWarning);
    const webFailure = failures.find(
      (entry) => entry.profile === WEB_PROFILE_NAME && entry.result && entry.result.manualCommand
    );
    // Keep the single-target result shape (updated / generation / health) the
    // callers already read; only message, warnings and targets are summarized.
    const merged = { ...successes[0].result };
    merged.updated = successes.some((entry) => entry.result.updated === true);
    const desktopSuccess = successes.find((entry) => entry.profile === DESKTOP_PROFILE_NAME);
    if (desktopSuccess) {
      if (desktopSuccess.result.firstInstall !== undefined)
        merged.firstInstall = desktopSuccess.result.firstInstall;
      if (desktopSuccess.result.restartRequired !== undefined)
        merged.restartRequired = desktopSuccess.result.restartRequired;
    }
    return {
      ...merged,
      status: "ok",
      message: successes
        .map((entry) => entry.result.message)
        .filter(Boolean)
        .join(" "),
      ...(warnings.length ? { warnings } : {}),
      ...(webFailure ? { manualCommand: webFailure.result.manualCommand } : {}),
      targets,
    };
  }
  if (failures.length) {
    const first = failures[0];
    return {
      status: "error",
      ...dshErrorFields(first.result, first),
      ...(failures.length > 1 ? { warnings: failures.slice(1).map(dshFailureWarning) } : {}),
      targets,
    };
  }
  const skipped = entries.find(
    (entry) => entry.role !== "not-applicable" && entry.result && entry.result.status === "skipped"
  );
  if (skipped) return { ...skipped.result, targets };
  const parts = entries.map((entry) => `${entry.profile}: ${entry.reason || "not-applicable"}`);
  let message = `No applicable DeepSeek Harness target (${parts.join("; ")})`;
  if (entries.some((entry) => entry.reason === "desktop-profile-uninitialized")) {
    message += "; open the DeepSeek Harness desktop app once to initialize its profile";
  }
  return { status: "skipped", reason: "no-applicable-target", message, targets };
}

// The error fields for a side whose post-operation conclusion is present or
// unknown. Only a side whose flow actually failed can contribute its own error
// fields; an ok/skipped result or no result at all must not turn into a bogus
// "bridge-not-installed" failure, so it gets the "still registered / could not
// confirm" text instead. The uninstall notice branch uses this same function.
function dshUninstallConclusionFields(entry) {
  const failed = entry.result && dshOutcome(entry.result) === "failed";
  const fields = failed ? dshErrorFields(entry.result, entry) : {};
  if (fields.reason) return fields;
  return {
    ...fields,
    reason: "uninstall-unconfirmed",
    message:
      fields.message ||
      `DeepSeek Harness ${entry.profile} still has a Clawd registration, or it could not be confirmed, after uninstall`,
  };
}

// Map one resolved target entry onto the notice outcome this profile applies.
// The flow's own result decides for anything that actually ran; a report-only
// diagnose is the only no-flow case that is a real failure.
function dshNoticeOutcome(operation, entry) {
  if (!entry) return { operation, notApplicable: true };
  const result = entry.result;
  // A failed result can still hand the user a manual command (e.g. no global
  // CLI); it must reach the notice rules together with the failure.
  const manualCommands =
    typeof (result && result.manualCommand) === "string" && result.manualCommand
      ? result.manualCommand.split("\n")
      : null;
  const manualBundleHash = (result && result.manualBundleHash) || null;
  const asFailure = (reason, message) => ({
    operation,
    manualCommands,
    manualBundleHash,
    failure: {
      reason: reason || entry.reason || "unexpected-error",
      targetReason: (result && (result.targetReason || result.reason)) || entry.reason || null,
      message: message !== undefined ? message : result ? result.message : null,
      residuePath: result && result.residuePath,
      referencePath: result && result.referencePath,
      lockPath: result && result.lockPath,
      repairPath: result && result.repairPath,
      healthReason: result && result.healthReason,
      cleanupReason: result && result.cleanupReason,
    },
  });

  if (operation === "uninstall") {
    // The post-operation disk read is the truth: confirmed gone clears this
    // side's notices; anything else is reported as a failure, using the same
    // reason/message the summary chose.
    if (entry.registrationAfter === "removed") {
      return { operation, notApplicable: true, removedOk: true };
    }
    const fields = dshUninstallConclusionFields(entry);
    return asFailure(fields.reason, fields.message);
  }

  if (entry.ranFlow !== true) {
    if (entry.role === "diagnose" && result) return asFailure(result.reason, result.message);
    return { operation, notApplicable: true };
  }
  if (result.status === "error") return asFailure(result.reason, result.message);
  return {
    operation,
    status: result.status,
    removedOk:
      result.status === "ok" ||
      (result.status === "skipped" && result.reason === "bridge-not-installed"),
    bundleHash: result.generation ? path.basename(result.generation) : null,
    restartRequired: result.restartRequired === true,
    firstInstall: result.firstInstall === true,
    manualCommands,
    manualBundleHash,
  };
}

module.exports = {
  BRIDGE_PACKAGE_NAME,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_SOURCE_FILES,
  DEFAULT_OPERATION_TIMEOUT_MS,
  DESKTOP_INSPECTION_LATCH_FILE,
  DESKTOP_PROFILE_NAME,
  DSH_DESKTOP_VERSION_TIMEOUT_MS,
  DSH_NPM_VERSION_TIMEOUT_MS,
  DSH_PROFILE_NAMES,
  DSH_RESTART_HINT,
  DSH_RESULT_SCHEMA_VERSION,
  DSH_RESULT_SENTINEL,
  DSH_VERSION_FAMILIES,
  DSH_WINDOWS_POWERSHELL_TIMEOUT_MS,
  DSH_WRITE_TIMEOUT_MS,
  MANAGED_OWNER,
  MANIFEST_FILE,
  MANIFEST_SCHEMA_VERSION,
  MANUAL_GENERATION_REFERENCE_SCHEMA_VERSION,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_MUTATION_LOCK_OPERATION_TIMEOUT_MS,
  MUTATION_LOCK_SCHEMA_VERSION,
  MUTATION_LOCK_STALE_MULTIPLIER,
  POSIX_DISCOVERABLE_COMMANDS,
  PREFERRED_DSH_CONTRACT,
  PREFERRED_DSH_FAMILY,
  REPAIR_OPERATION_SCHEMA_VERSION,
  SOURCE_AUDIT_BASELINE_COMMIT,
  SUPPORTED_DSH_RANGE,
  SUPPORTED_DSH_VERSION,
  VERIFIED_DSH_ARTIFACT,
  VERIFIED_DSH_ARTIFACTS,
  VERIFIED_DSH_ARTIFACT_INTEGRITY,
  WEB_PROFILE_NAME,
  buildManualDshCommand,
  compareDshVersions,
  compareVersions,
  computeExpectedSourceHashesSync,
  dependencySourcePath,
  digestBridgeFiles,
  dshCleanupPausedWarning,
  dshCommandPathsSync,
  dshContractForMarker,
  dshContractForVersion,
  dshDiagnoseMessage,
  dshFailureWarning,
  dshFamilyForVersion,
  dshMarkerIdentity,
  dshNoticeOutcome,
  dshOutcome,
  dshOwnershipFailureResult,
  dshRegistrationAfterFromTarget,
  dshSuccessMessage,
  dshTargetContract,
  dshTargetsMap,
  dshUninstallConclusionFields,
  dshUnsupportedVersionResult,
  exists,
  extractDshBinCandidates,
  extractDshVersionToken,
  freezeDshOperationOptions,
  hashBridgeDirectory,
  hashBridgeDirectorySync,
  healthFingerprint,
  inspectResolvedPackage,
  inspectResolvedPackageSync,
  inspectionLatchPath,
  inspectionLatchResult,
  isDirectory,
  isIntactManaged,
  isManagedGenerationRecord,
  isMarkerOwned,
  isPathWithin,
  isSupportedDshVersion,
  isUnknownCommandResult,
  isValidManualGenerationReference,
  isValidRepairOperation,
  managedProfileRemovalResidueLocation,
  managedProfileRemovalResidueResult,
  manualGenerationReferenceError,
  manualGenerationReferencePath,
  manualGenerationReferenceResult,
  normalizeDshProfileName,
  packagePath,
  parseDshInstallerResult,
  parseDshVersion,
  parseInspectionLatch,
  parseStrictDshVersion,
  physicalFileSystem,
  pluginDisabledInDshResult,
  readFileStateHash,
  readJson,
  readJsonSync,
  readSourceBundle,
  repairNeedsInspectionResult,
  repairOperationPath,
  repairRecordResult,
  resolveBridgeSourceDir,
  resolveCanonicalDshHome,
  resolveCanonicalLocalPath,
  resolveDshHome,
  resolveDshInstallRootSync,
  resolveDshProfileDir,
  resolveManagedRoot,
  sameManualGenerationReference,
  sameResolvedPath,
  sourceClawdVersion,
  summarizeDshInstallResults,
  supportedDshRangeLabel,
};
