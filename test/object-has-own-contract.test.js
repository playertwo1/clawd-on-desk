"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const LOCAL_DIRS = ["src", "agents", "scripts", "test"];
const LEGACY_CALL = ["Object", "prototype", "hasOwnProperty", "call"].join(".");

function findLegacyHasOwnPropertyCalls(
  rootDir,
  { dirs = LOCAL_DIRS, excludeRelPaths = new Set() } = {}
) {
  const violations = [];
  function walk(absDir, relPrefix) {
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const absPath = path.join(absDir, ent.name);
      const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === "node_modules" || ent.name === ".git") continue;
        walk(absPath, relPath);
      } else if (/\.(js|mjs|cjs)$/.test(ent.name)) {
        if (excludeRelPaths.has(relPath)) continue;
        const text = fs.readFileSync(absPath, "utf8");
        if (!text.includes(LEGACY_CALL)) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(LEGACY_CALL)) {
            violations.push(`${relPath}:${i + 1}`);
          }
        }
      }
    }
  }
  for (const dir of dirs) {
    walk(path.join(rootDir, dir), dir);
  }
  return violations;
}

test("local directories use Object.hasOwn instead of legacy hasOwnProperty.call", () => {
  const violations = findLegacyHasOwnPropertyCalls(REPO_ROOT, {
    excludeRelPaths: new Set(["test/object-has-own-contract.test.js"]),
  });
  assert.deepEqual(
    violations,
    [],
    `Found legacy ${LEGACY_CALL} in local directories (use Object.hasOwn instead):\n${violations.join("\n")}`
  );
});

test("regression guard flags legacy call in local dirs and allows it in hooks/", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-has-own-contract-"));
  try {
    for (const dir of ["src", "agents", "scripts", "test", "hooks"]) {
      fs.mkdirSync(path.join(tmpDir, dir), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, dir, "sample.js"),
        `const ok = ${LEGACY_CALL}(obj, "k");\n`,
        "utf8"
      );
    }

    const violations = findLegacyHasOwnPropertyCalls(tmpDir);
    assert.deepEqual(violations.sort(), [
      "agents/sample.js:1",
      "scripts/sample.js:1",
      "src/sample.js:1",
      "test/sample.js:1",
    ]);

    // Removing the local violations leaves hooks/ allowed.
    for (const dir of LOCAL_DIRS) {
      fs.writeFileSync(
        path.join(tmpDir, dir, "sample.js"),
        'const ok = Object.hasOwn(obj, "k");\n',
        "utf8"
      );
    }
    assert.deepEqual(findLegacyHasOwnPropertyCalls(tmpDir), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
