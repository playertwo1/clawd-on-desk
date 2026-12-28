"use strict";

const path = require("node:path");

const SETTINGS_TAB_AGENTS_SCRIPTS = [
  "settings-tab-agents-provider-quota.js",
  "settings-tab-agents-notices-claude.js",
  "settings-tab-agents-custom-wsl-codex.js",
  "settings-tab-agents.js",
];

function getSettingsTabAgentsScriptPaths(srcDir) {
  return SETTINGS_TAB_AGENTS_SCRIPTS.map((name) => path.join(srcDir, name));
}

module.exports = {
  SETTINGS_TAB_AGENTS_SCRIPTS,
  getSettingsTabAgentsScriptPaths,
};
