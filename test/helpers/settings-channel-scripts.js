"use strict";

const path = require("node:path");

const SETTINGS_CHANNEL_SCRIPTS = [
  "settings-channel-shared.js",
  "settings-channel-telegram.js",
  "settings-channel-feishu.js",
  "settings-channel-slack.js",
  "settings-channel-ntfy.js",
  "settings-tab-telegram-approval.js",
];

function getSettingsChannelScriptPaths(srcDir) {
  return SETTINGS_CHANNEL_SCRIPTS.map((name) => path.join(srcDir, name));
}

module.exports = {
  SETTINGS_CHANNEL_SCRIPTS,
  getSettingsChannelScriptPaths,
};
