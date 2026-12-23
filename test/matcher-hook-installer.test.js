const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  replaceEntry,
  normalizeNestedHookEntries,
  normalizeFlatHookEntries,
  readSettingsJson,
  removeMatchingHookObjects,
  unregisterEventHooksAtPath,
} = require("../hooks/matcher-hook-installer");
const { registerGeminiHooks } = require("../hooks/gemini-install");
const { registerReasonixHooks } = require("../hooks/reasonix-install");

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clawd-matcher-installer-"));
}

test("replaceEntry clears stale keys and copies source properties in place", () => {
  const target = { stale: true, matcher: "old" };
  replaceEntry(target, { matcher: "*", hooks: [{ command: "new" }] });
  assert.deepEqual(target, { matcher: "*", hooks: [{ command: "new" }] });
  assert.equal(Object.hasOwn(target, "stale"), false);
});

test("normalizeNestedHookEntries migrates flat entries, preserves shared foreign hooks, and deduplicates", () => {
  const desired = {
    matcher: "*",
    hooks: [{ name: "clawd", type: "command", command: "node hook.js" }],
  };
  const entries = [
    { command: "old hook.js" },
    { matcher: "Bash", hooks: [{ command: "foreign" }, { command: "old hook.js" }] },
    { matcher: "*", hooks: [{ command: "dup hook.js" }] },
  ];

  const result = normalizeNestedHookEntries(entries, {
    matchesHook: (hook) =>
      !!(hook && typeof hook.command === "string" && hook.command.includes("hook.js")),
    buildEntry: () => ({
      matcher: "*",
      hooks: [{ name: "clawd", type: "command", command: "node hook.js" }],
    }),
    isDesiredEntry: (entry) =>
      entry.matcher === "*" &&
      Array.isArray(entry.hooks) &&
      entry.hooks.length === 1 &&
      entry.hooks[0].command === "node hook.js",
  });

  assert.deepEqual(result, { matched: true, changed: true });
  assert.deepEqual(entries, [desired, { matcher: "Bash", hooks: [{ command: "foreign" }] }]);
});

test("normalizeFlatHookEntries normalizes first matching entry and removes duplicates", () => {
  const entries = [
    { match: "Bash", command: "foreign" },
    { match: "old", command: "old reasonix-hook.js", timeout: 30000 },
    { match: "*", command: "dup reasonix-hook.js" },
  ];

  const result = normalizeFlatHookEntries(entries, {
    matchesCommand: (cmd) => typeof cmd === "string" && cmd.includes("reasonix-hook.js"),
    buildEntry: () => ({ match: "*", command: "node reasonix-hook.js" }),
    normalizeEntry: (entry) => {
      const changed = entry.command !== "node reasonix-hook.js" || entry.timeout != null;
      entry.command = "node reasonix-hook.js";
      entry.match = "*";
      delete entry.timeout;
      return changed;
    },
  });

  assert.deepEqual(result, { matched: true, changed: true });
  assert.deepEqual(entries, [
    { match: "Bash", command: "foreign" },
    { match: "*", command: "node reasonix-hook.js" },
  ]);
});

test("readSettingsJson strips UTF-8 BOM and uses configurable error labels", () => {
  const tmpDir = makeTmpDir();
  try {
    const bomPath = path.join(tmpDir, "settings.json");
    fs.writeFileSync(bomPath, '\uFEFF{"theme":"dark"}', "utf-8");
    assert.deepEqual(readSettingsJson(bomPath), { theme: "dark" });

    const missingPath = path.join(tmpDir, "missing.json");
    assert.deepEqual(readSettingsJson(missingPath), {});
    assert.equal(readSettingsJson(missingPath, { returnNullOnMissing: true }), null);

    const badPath = path.join(tmpDir, "config.json");
    fs.writeFileSync(badPath, "{invalid", "utf-8");
    assert.throws(
      () => readSettingsJson(badPath, { label: "config.json" }),
      /Failed to read config\.json:/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("removeMatchingHookObjects and unregisterEventHooksAtPath support hook-object matching", () => {
  const tmpDir = makeTmpDir();
  try {
    const configPath = path.join(tmpDir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        hooks: {
          events: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "process",
                    command: "/usr/bin/node",
                    args: ["/app/zcode-hook.js", "SessionStart"],
                  },
                  { type: "process", command: "/usr/bin/node", args: ["/app/other.js"] },
                ],
              },
            ],
          },
        },
      }),
      "utf-8"
    );

    const res = unregisterEventHooksAtPath(configPath, {
      events: ["SessionStart"],
      label: "config.json",
      getContainer: (settings) => settings.hooks && settings.hooks.events,
      matchesHook: (hook) =>
        !!(hook && Array.isArray(hook.args) && hook.args.some((a) => a.includes("zcode-hook.js"))),
      options: { silent: true },
    });

    assert.equal(res.removed, 1);
    assert.equal(res.changed, true);
    const updated = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    assert.deepEqual(updated.hooks.events.SessionStart, [
      { hooks: [{ type: "process", command: "/usr/bin/node", args: ["/app/other.js"] }] },
    ]);

    const direct = removeMatchingHookObjects("not-an-array", () => true);
    assert.deepEqual(direct, { entries: "not-an-array", removed: 0, changed: false });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("registerGeminiHooks and registerReasonixHooks strip UTF-8 BOM on install", () => {
  const tmpDir = makeTmpDir();
  try {
    const geminiPath = path.join(tmpDir, "gemini-settings.json");
    fs.writeFileSync(geminiPath, '\uFEFF{"existing":true}\n', "utf-8");
    const geminiRes = registerGeminiHooks({
      settingsPath: geminiPath,
      nodeBin: "/usr/local/bin/node",
      silent: true,
    });
    assert.ok(geminiRes.added > 0);
    const geminiSaved = JSON.parse(fs.readFileSync(geminiPath, "utf-8"));
    assert.equal(geminiSaved.existing, true);

    const reasonixPath = path.join(tmpDir, "reasonix-settings.json");
    fs.writeFileSync(reasonixPath, '\uFEFF{"existing":true}\n', "utf-8");
    const reasonixRes = registerReasonixHooks({
      settingsPath: reasonixPath,
      nodeBin: "/usr/local/bin/node",
      silent: true,
    });
    assert.ok(reasonixRes.added > 0);
    const reasonixSaved = JSON.parse(fs.readFileSync(reasonixPath, "utf-8"));
    assert.equal(reasonixSaved.existing, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
