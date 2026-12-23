"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.join(__dirname, "..");
const CHUNK_SIZE = 100;

function runGit(args) {
  return spawnSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

function refExists(ref) {
  if (!ref) return false;
  const result = runGit(["rev-parse", "--verify", "--quiet", ref]);
  return result.status === 0;
}

function parseArgs(argv) {
  let since = null;
  let staged = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--staged") {
      staged = true;
    } else if (arg.startsWith("--since=")) {
      since = arg.slice("--since=".length).trim();
    } else if (arg === "--since" && i + 1 < argv.length) {
      since = String(argv[i + 1]).trim();
      i += 1;
    }
  }
  return { since, staged };
}

function resolveBaseRef(explicitSince, env = process.env) {
  if (explicitSince) {
    return refExists(explicitSince) ? explicitSince : null;
  }
  const candidates = [];
  if (env.GITHUB_BASE_REF) {
    candidates.push(`origin/${env.GITHUB_BASE_REF}`, env.GITHUB_BASE_REF);
  }
  candidates.push("origin/main", "main");
  for (const candidate of candidates) {
    if (refExists(candidate)) return candidate;
  }
  return null;
}

function collectLines(result) {
  if (!result || result.status !== 0 || !result.stdout) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function collectChangedFiles(baseRef, { staged = false } = {}) {
  const files = new Set();

  if (staged) {
    for (const file of collectLines(
      runGit(["diff", "--name-only", "--cached", "--diff-filter=ACMR"])
    )) {
      files.add(file);
    }
  } else {
    if (baseRef) {
      for (const file of collectLines(
        runGit(["diff", "--name-only", "--diff-filter=ACMR", `${baseRef}...HEAD`])
      )) {
        files.add(file);
      }
    }

    for (const file of collectLines(
      runGit(["diff", "--name-only", "--cached", "--diff-filter=ACMR"])
    )) {
      files.add(file);
    }

    for (const file of collectLines(runGit(["diff", "--name-only", "--diff-filter=ACMR"]))) {
      files.add(file);
    }

    for (const file of collectLines(runGit(["ls-files", "--others", "--exclude-standard"]))) {
      files.add(file);
    }
  }

  return Array.from(files)
    .filter((relPath) => {
      const fullPath = path.join(REPO_ROOT, relPath);
      try {
        return fs.statSync(fullPath).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

function main() {
  const { since, staged } = parseArgs(process.argv.slice(2));
  const baseRef = staged ? null : resolveBaseRef(since);
  const changedFiles = collectChangedFiles(baseRef, { staged });

  if (changedFiles.length === 0) {
    console.log(staged ? "No staged files to check." : "No changed files to check.");
    process.exit(0);
  }

  let biomeBin;
  try {
    biomeBin = require.resolve("@biomejs/biome/bin/biome", { paths: [REPO_ROOT] });
  } catch {
    console.error("Biome is not installed. Run `npm install` or `npm ci` first.");
    process.exit(1);
  }

  for (let i = 0; i < changedFiles.length; i += CHUNK_SIZE) {
    const chunk = changedFiles.slice(i, i + CHUNK_SIZE);
    const result = spawnSync(
      process.execPath,
      [biomeBin, "check", "--no-errors-on-unmatched", ...chunk],
      {
        cwd: REPO_ROOT,
        stdio: "inherit",
      }
    );
    if (result.error) {
      console.error(result.error.message);
      process.exit(1);
    }
    if (result.status !== 0) {
      process.exit(result.status == null ? 1 : result.status);
    }
  }
}

module.exports = {
  resolveBaseRef,
};

if (require.main === module) {
  main();
}
