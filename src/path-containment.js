"use strict";

const path = require("path");

function isPathInsideDir(baseDir, candidatePath, pathModule = path) {
  if (!baseDir || !candidatePath) return false;
  const base = pathModule.resolve(baseDir);
  const candidate = pathModule.resolve(candidatePath);
  const relative = pathModule.relative(base, candidate);
  const firstSegment = relative.split(/[\\/]/)[0];
  return (
    relative === "" || (!!relative && firstSegment !== ".." && !pathModule.isAbsolute(relative))
  );
}

module.exports = {
  isPathInsideDir,
};
