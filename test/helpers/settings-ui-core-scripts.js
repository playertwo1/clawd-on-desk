"use strict";

const path = require("node:path");

const SETTINGS_UI_CORE_SCRIPTS = [
  "document-lang.js",
  "settings-ui-primitives.js",
  "settings-ui-navigation.js",
  "settings-ui-sync.js",
  "settings-ui-modals.js",
  "settings-ui-core.js",
];

function getSettingsUiCoreScriptPaths(srcDir) {
  return SETTINGS_UI_CORE_SCRIPTS.map((name) => path.join(srcDir, name));
}

module.exports = {
  SETTINGS_UI_CORE_SCRIPTS,
  getSettingsUiCoreScriptPaths,
};
