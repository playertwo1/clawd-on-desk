"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const yaml = require("js-yaml");

const { resolveBaseRef } = require("../scripts/lint-changed");

const ROOT = path.join(__dirname, "..");

function unwrapExpression(value) {
  return String(value ?? "")
    .trim()
    .replace(/^\$\{\{\s*/, "")
    .replace(/\s*\}\}$/, "")
    .trim();
}

test("lint-changed: resolveBaseRef handles shell metacharacters in GITHUB_BASE_REF without executing commands", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-lint-changed-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const payloads = [
    (marker) =>
      `main; ${process.execPath} -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')"`,
    (marker) =>
      `$(${process.execPath} -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')")`,
    (marker) =>
      `\`${process.execPath} -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')"\``,
    (marker) =>
      `main & ${process.execPath} -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')"`,
    (marker) =>
      `main | ${process.execPath} -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')"`,
  ];

  for (let i = 0; i < payloads.length; i += 1) {
    const marker = path.join(tmpDir, `injected-${i}.txt`);
    const ref = payloads[i](marker);
    const resolved = resolveBaseRef(null, { GITHUB_BASE_REF: ref });

    assert.strictEqual(
      fs.existsSync(marker),
      false,
      `shell metacharacters in GITHUB_BASE_REF must not execute commands (payload #${i})`
    );
    assert.notStrictEqual(resolved, ref);
    assert.notStrictEqual(resolved, `origin/${ref}`);
    assert.ok(
      resolved === null || resolved === "origin/main" || resolved === "main",
      `expected fallback base ref or null, got ${JSON.stringify(resolved)}`
    );
  }
});

test("lint-changed: resolveBaseRef resolves a valid GITHUB_BASE_REF", () => {
  const resolved = resolveBaseRef(null, { GITHUB_BASE_REF: "HEAD" });
  assert.ok(
    resolved === "origin/HEAD" || resolved === "HEAD",
    `expected origin/HEAD or HEAD, got ${JSON.stringify(resolved)}`
  );
});

test("lint-changed: test.yml passes github.base_ref via env and never interpolates it in run", () => {
  const workflowPath = path.join(ROOT, ".github", "workflows", "test.yml");
  const workflow = yaml.load(fs.readFileSync(workflowPath, "utf8"));

  for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === "string") {
        assert.doesNotMatch(
          step.run,
          /\$\{\{[^}]*github\.base_ref[^}]*\}\}/,
          `job "${jobName}" step "${step.name ?? step.run}" must not interpolate github.base_ref in run`
        );
      }
    }
  }

  const lintSteps = workflow.jobs?.lint?.steps ?? [];
  const prLintStep = lintSteps.find(
    (step) => unwrapExpression(step.if) === "github.event_name == 'pull_request'"
  );
  assert.ok(prLintStep, "pull_request lint step must exist in test.yml");
  assert.match(
    String(prLintStep.env?.GITHUB_BASE_REF ?? "").trim(),
    /^\$\{\{\s*github\.base_ref\s*\}\}$/
  );
  assert.strictEqual(String(prLintStep.run ?? "").trim(), "npm run lint:changed");
});
