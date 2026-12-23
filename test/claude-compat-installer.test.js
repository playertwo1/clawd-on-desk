const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  reconcileClaudeCompatCommandHooks,
  unregisterClaudeCompatHooksAtPath,
} = require("../hooks/claude-compat-installer");
const { buildWindowsEncodedNodeHookCommand } = require("../hooks/json-utils");

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clawd-claude-compat-installer-"));
}

test("reconcileClaudeCompatCommandHooks preserves flat in-place updates and matches encoded Windows commands", () => {
  const encodedOld = buildWindowsEncodedNodeHookCommand(
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\old\\codebuddy-hook.js",
    []
  );
  const settings = {
    hooks: {
      SessionStart: [
        { type: "command", command: '"/old/node" "/old/codebuddy-hook.js"', customField: "keep" },
      ],
      Stop: [{ matcher: "", hooks: [{ type: "command", command: encodedOld }] }],
    },
  };

  const res = reconcileClaudeCompatCommandHooks(settings, {
    events: ["SessionStart", "Stop", "Notification"],
    marker: "codebuddy-hook.js",
    hookScript: "/new/codebuddy-hook.js",
    nodeBin: "/usr/bin/node",
  });

  assert.equal(res.added, 1);
  assert.equal(res.updated, 2);
  assert.equal(res.skipped, 0);
  assert.equal(res.changed, true);

  // Flat entry is updated in-place without changing its structure
  assert.deepEqual(settings.hooks.SessionStart, [
    { type: "command", command: '"/usr/bin/node" "/new/codebuddy-hook.js"', customField: "keep" },
  ]);
  // Encoded Windows command is matched and updated
  assert.deepEqual(settings.hooks.Stop, [
    {
      matcher: "",
      hooks: [{ type: "command", command: '"/usr/bin/node" "/new/codebuddy-hook.js"' }],
    },
  ]);
  // Missing event is added in nested Claude-compatible format
  assert.deepEqual(settings.hooks.Notification, [
    {
      matcher: "",
      hooks: [{ type: "command", command: '"/usr/bin/node" "/new/codebuddy-hook.js"' }],
    },
  ]);
});

test("unregisterClaudeCompatHooksAtPath strips BOM, removes command & http hooks, and optionally tags INVALID_JSON", () => {
  const tmpDir = makeTmpDir();
  try {
    const settingsPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      "\uFEFF" +
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                matcher: "",
                hooks: [{ type: "command", command: '"/usr/bin/node" "/app/workbuddy-hook.js"' }],
              },
            ],
            PermissionRequest: [
              { matcher: "", hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission" }] },
              { matcher: "", hooks: [{ type: "http", url: "https://foreign.example/hook" }] },
            ],
          },
        }),
      "utf-8"
    );

    const res = unregisterClaudeCompatHooksAtPath(settingsPath, {
      events: ["SessionStart"],
      marker: "workbuddy-hook.js",
      removePermissionHook: (hook) =>
        hook && hook.type === "http" && hook.url.includes("127.0.0.1"),
      options: { silent: true },
    });

    assert.equal(res.removed, 2);
    assert.equal(res.changed, true);
    const saved = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    assert.equal(saved.hooks.SessionStart, undefined);
    assert.deepEqual(saved.hooks.PermissionRequest, [
      { matcher: "", hooks: [{ type: "http", url: "https://foreign.example/hook" }] },
    ]);

    const badPath = path.join(tmpDir, "broken.json");
    fs.writeFileSync(badPath, "{bad json", "utf-8");
    assert.throws(
      () =>
        unregisterClaudeCompatHooksAtPath(badPath, {
          events: ["SessionStart"],
          marker: "workbuddy-hook.js",
          tagInvalidJson: true,
          options: { silent: true },
        }),
      (err) => err.code === "INVALID_JSON" && err.settingsPath === badPath
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
