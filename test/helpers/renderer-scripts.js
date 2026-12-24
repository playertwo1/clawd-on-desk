"use strict";

const path = require("node:path");

const RENDERER_SCRIPTS = [
  "pet-accessory-layout.js",
  "pet-accessory-mirror.js",
  "pet-accessory-descriptor.js",
  "pet-visual-swap-policy.js",
  "renderer-audio.js",
  "renderer-sampling-power.js",
  "renderer-accessories.js",
  "renderer-eye-tracking.js",
  "renderer-reactions.js",
  "renderer-recovery.js",
  "renderer.js",
];

function getRendererScriptPaths(srcDir) {
  return RENDERER_SCRIPTS.map((name) => path.join(srcDir, name));
}

module.exports = {
  RENDERER_SCRIPTS,
  getRendererScriptPaths,
};
