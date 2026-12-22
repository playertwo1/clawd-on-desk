"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const REPO_ROOT = path.join(__dirname, "..");

function setupGitHooks(cwd = REPO_ROOT) {
  const insideWorkTree = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    encoding: "utf8",
  });

  if (
    insideWorkTree.error ||
    insideWorkTree.status !== 0 ||
    String(insideWorkTree.stdout || "").trim() !== "true"
  ) {
    return { configured: false, reason: "not-a-git-repo" };
  }

  const result = spawnSync("git", ["config", "core.hooksPath", ".githooks"], {
    cwd,
    encoding: "utf8",
  });

  if (result.error || result.status !== 0) {
    return { configured: false, reason: "git-config-failed" };
  }

  return { configured: true };
}

if (require.main === module) {
  setupGitHooks();
}

module.exports = { setupGitHooks };
