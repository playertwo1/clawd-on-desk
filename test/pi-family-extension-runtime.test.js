"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const childProcess = require("node:child_process");

const RUNTIME_PATH = require.resolve("../hooks/pi-family-extension-runtime");
const piCore = require("../hooks/pi-extension-core");

function loadFreshRuntime() {
  delete require.cache[RUNTIME_PATH];
  return require(RUNTIME_PATH);
}

function withPatchedEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}

function withPatchedPlatform(platform, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, "platform", descriptor);
    }
  }
}

function withPatchedRuntimeEnv(setup, fn) {
  const origSync = childProcess.execFileSync;
  const origAsync = childProcess.execFile;
  const origNow = Date.now;
  const origCwd = process.cwd;

  if (setup.execFileSync) childProcess.execFileSync = setup.execFileSync;
  if (setup.execFile) childProcess.execFile = setup.execFile;
  if (setup.now) Date.now = setup.now;
  if (setup.cwd) process.cwd = setup.cwd;

  try {
    return withPatchedEnv(setup.env || { TMUX: undefined, TMUX_PANE: undefined }, () => {
      if (setup.platform) {
        return withPatchedPlatform(setup.platform, fn);
      }
      return fn();
    });
  } finally {
    childProcess.execFileSync = origSync;
    childProcess.execFile = origAsync;
    Date.now = origNow;
    process.cwd = origCwd;
  }
}

describe("pi-family-extension-runtime", () => {
  it("preserves the exact public export surface", () => {
    const runtime = loadFreshRuntime();
    assert.deepStrictEqual(Object.keys(runtime).sort(), [
      "attachExtension",
      "default",
      "getProcessMetadata",
      "postState",
      "readRuntimePort",
    ]);
    assert.strictEqual(runtime.default, runtime);
  });

  it("caches process ancestry for the process lifetime past 2000ms with fresh cwd and tmuxSocket", () => {
    let now = 1000;
    let currentCwd = "/work/repo-a";
    let syncCalls = 0;
    let asyncCalls = 0;
    const pid = process.pid;

    const psTable = [
      `  ${pid}  2000  node`,
      "  2000  1500  zsh",
      "  1500  1000  kitty",
      "  1000     1  systemd",
      "     1     0  systemd",
    ].join("\n");

    withPatchedRuntimeEnv(
      {
        platform: "linux",
        now: () => now,
        cwd: () => currentCwd,
        env: { TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: undefined },
        execFileSync: (file, args) => {
          syncCalls += 1;
          assert.strictEqual(file, "ps");
          assert.deepStrictEqual(args, ["-A", "-o", "pid=,ppid=,comm="]);
          return psTable;
        },
        execFile: () => {
          asyncCalls += 1;
        },
      },
      () => {
        const runtime = loadFreshRuntime();
        const first = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1);
        assert.strictEqual(asyncCalls, 0);
        assert.deepStrictEqual(first.pidChain, [pid, 2000, 1500, 1000]);
        assert.strictEqual(first.sourcePid, 1500);
        assert.strictEqual(first.cwd, "/work/repo-a");
        assert.strictEqual(first.tmuxSocket, "/tmp/tmux-1000/default");

        // Advance past the old 2000ms TTL and well into a long-lived session.
        now += 60000;
        currentCwd = "/work/repo-b";
        process.env.TMUX = "/tmp/tmux-1000/other,456,1";

        const second = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1, "ancestry must not re-spawn after 2000ms");
        assert.strictEqual(asyncCalls, 0);
        assert.deepStrictEqual(second.pidChain, [pid, 2000, 1500, 1000]);
        assert.strictEqual(second.sourcePid, 1500);
        assert.strictEqual(second.cwd, "/work/repo-b", "cwd must be read fresh on every call");
        assert.strictEqual(
          second.tmuxSocket,
          "/tmp/tmux-1000/other",
          "tmuxSocket must be parsed fresh from TMUX env"
        );
      }
    );
  });

  it("parses single-call Unix ps snapshot, preserves rawName for detectEditor, and stops at systemBoundary", () => {
    const pid = process.pid;
    let syncCalls = 0;

    const psTable = [
      `  ${pid}  3000  /usr/local/bin/node`,
      "  3000  2500  /Applications/Visual Studio Code.app/Contents/MacOS/Electron",
      "  2500  2000  launchd",
      "  2000  1500  kitty",
      "  1500     1  init",
    ].join("\n");

    withPatchedRuntimeEnv(
      {
        platform: "darwin",
        execFileSync: (file, args) => {
          syncCalls += 1;
          assert.strictEqual(file, "ps");
          assert.deepStrictEqual(args, ["-A", "-o", "pid=,ppid=,comm="]);
          return psTable;
        },
        execFile: () => {
          throw new Error("unexpected async call");
        },
      },
      () => {
        const runtime = loadFreshRuntime();
        const meta = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1, "single ps snapshot call");
        assert.strictEqual(meta.editor, "code", "rawName path check must detect VS Code");
        assert.strictEqual(meta.sourcePid, 3000, "editor process selected as sourcePid");
        assert.deepStrictEqual(
          meta.pidChain,
          [pid, 3000, 2500],
          "walk must stop at launchd system boundary and not include pid 2000"
        );
      }
    );
  });

  it("warms ancestry cache asynchronously in attachExtension so subsequent calls do zero sync spawns", () => {
    const pid = process.pid;
    let syncCalls = 0;
    const asyncQueue = [];

    const psTable = [`  ${pid}  4000  node`, "  4000  3000  kitty", "  3000     1  systemd"].join(
      "\n"
    );

    withPatchedRuntimeEnv(
      {
        platform: "linux",
        execFileSync: () => {
          syncCalls += 1;
          throw new Error("sync spawn should not run after async warm-up completes");
        },
        execFile: (file, args, options, cb) => {
          asyncQueue.push({ file, args, options, cb });
        },
      },
      () => {
        const runtime = loadFreshRuntime();
        const fakeApi = { on() {} };
        const fakeCore = {
          attach() {},
          shouldReport: () => true,
          buildPayload: (opts) => opts,
          pickSourcePid: piCore.pickSourcePid,
        };

        runtime.attachExtension(fakeApi, fakeCore);
        assert.strictEqual(asyncQueue.length, 1, "attachExtension starts async ancestry warm-up");
        assert.strictEqual(asyncQueue[0].file, "ps");
        assert.deepStrictEqual(asyncQueue[0].args, ["-A", "-o", "pid=,ppid=,comm="]);

        // Duplicate attachExtension while in flight must not spawn a second ps process.
        runtime.attachExtension(fakeApi, fakeCore);
        assert.strictEqual(asyncQueue.length, 1, "overlapping async warm-up is deduplicated");

        // Resolve async warm-up.
        asyncQueue[0].cb(null, psTable, "");

        const meta = runtime.getProcessMetadata(fakeCore);
        assert.strictEqual(syncCalls, 0);
        assert.deepStrictEqual(meta.pidChain, [pid, 4000, 3000]);
        assert.strictEqual(meta.sourcePid, 4000);
      }
    );
  });

  it("handles cold sync call racing with in-flight async warm-up and ignores stale async result", () => {
    const pid = process.pid;
    let syncCalls = 0;
    const asyncQueue = [];

    const syncTable = [`  ${pid}  5000  node`, "  5000  4000  alacritty"].join("\n");
    const staleAsyncTable = [`  ${pid}  9999  node`, "  9999  8888  kitty"].join("\n");

    withPatchedRuntimeEnv(
      {
        platform: "linux",
        execFileSync: () => {
          syncCalls += 1;
          return syncTable;
        },
        execFile: (file, args, options, cb) => {
          asyncQueue.push({ file, args, options, cb });
        },
      },
      () => {
        const runtime = loadFreshRuntime();
        runtime.attachExtension({ on() {} }, { attach() {}, pickSourcePid: piCore.pickSourcePid });
        assert.strictEqual(asyncQueue.length, 1);

        // Cold sync call arrives before async warm-up finishes.
        const cold = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1);
        assert.deepStrictEqual(cold.pidChain, [pid, 5000]);
        assert.strictEqual(cold.sourcePid, 5000);

        // Stale async warm-up resolves afterwards and must be ignored.
        asyncQueue[0].cb(null, staleAsyncTable, "");

        const after = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1);
        assert.deepStrictEqual(after.pidChain, [pid, 5000]);
        assert.strictEqual(after.sourcePid, 5000);
      }
    );
  });

  it("deduplicates async tmuxClient refreshes and respects the bounded refresh interval", () => {
    let now = 10000;
    const pid = process.pid;
    let syncTmuxCalls = 0;
    const tmuxCalls = [];

    const psTable = [`  ${pid}  6000  node`, "  6000  5000  kitty"].join("\n");

    withPatchedRuntimeEnv(
      {
        platform: "linux",
        now: () => now,
        env: { TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%4" },
        execFileSync: (file) => {
          if (file === "tmux") {
            syncTmuxCalls += 1;
            throw new Error("tmux must not run synchronously");
          }
          return psTable;
        },
        execFile: (file, args, _options, cb) => {
          if (file === "tmux") {
            tmuxCalls.push({ args, cb });
          } else {
            cb(null, psTable, "");
          }
        },
      },
      () => {
        const runtime = loadFreshRuntime();

        // First call schedules async tmux refresh and returns undefined synchronously.
        const first = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncTmuxCalls, 0);
        assert.strictEqual(first.tmuxSocket, "/tmp/tmux-1000/default");
        assert.strictEqual(first.tmuxClient, undefined);
        assert.strictEqual(tmuxCalls.length, 1);
        assert.deepStrictEqual(tmuxCalls[0].args, [
          "list-clients",
          "-t",
          "%4",
          "-F",
          "#{client_tty}",
        ]);

        // Second call while first tmux refresh is still in flight must deduplicate.
        runtime.getProcessMetadata(piCore);
        assert.strictEqual(tmuxCalls.length, 1, "in-flight tmux refresh must be deduplicated");

        // Resolve first refresh.
        tmuxCalls[0].cb(null, "/dev/pts/7\n", "");

        // Immediate call returns cached value without spawning a new refresh.
        now += 1000;
        const warm = runtime.getProcessMetadata(piCore);
        assert.strictEqual(warm.tmuxClient, "/dev/pts/7");
        assert.strictEqual(tmuxCalls.length, 1, "must not refresh before interval elapses");

        // After refresh interval elapses, schedules a background refresh while returning cached value.
        now += 5000;
        const refreshing = runtime.getProcessMetadata(piCore);
        assert.strictEqual(refreshing.tmuxClient, "/dev/pts/7");
        assert.strictEqual(tmuxCalls.length, 2, "schedules async refresh after interval");

        tmuxCalls[1].cb(null, "/dev/pts/9\n", "");
        const updated = runtime.getProcessMetadata(piCore);
        assert.strictEqual(updated.tmuxClient, "/dev/pts/9");
      }
    );
  });

  it("backs off on empty snapshot failure and retries asynchronously after cooldown", () => {
    let now = 5000;
    const pid = process.pid;
    let syncCalls = 0;
    const asyncQueue = [];

    const validPsTable = [`  ${pid}  7000  node`, "  7000  6000  ghostty"].join("\n");

    withPatchedRuntimeEnv(
      {
        platform: "linux",
        now: () => now,
        execFileSync: () => {
          syncCalls += 1;
          throw new Error("ps timed out");
        },
        execFile: (file, args, options, cb) => {
          asyncQueue.push({ file, args, options, cb });
        },
      },
      () => {
        const runtime = loadFreshRuntime();

        // First cold call fails transiently -> returns [process.pid], enters cooldown.
        const first = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1);
        assert.strictEqual(asyncQueue.length, 0);
        assert.deepStrictEqual(first.pidChain, [pid]);
        assert.strictEqual(first.sourcePid, undefined);

        // During 30s cooldown: no sync or async spawns.
        now += 10000;
        const duringCooldown = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1);
        assert.strictEqual(asyncQueue.length, 0);
        assert.deepStrictEqual(duringCooldown.pidChain, [pid]);

        // After 30s cooldown: triggers async retry without blocking synchronously.
        now += 25000;
        const afterCooldown = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1, "retry must be async, not sync");
        assert.strictEqual(asyncQueue.length, 1, "async retry started after cooldown");
        assert.deepStrictEqual(afterCooldown.pidChain, [pid]);

        // Overlapping call while async retry is in flight must deduplicate.
        runtime.getProcessMetadata(piCore);
        assert.strictEqual(asyncQueue.length, 1);

        // Async retry succeeds -> ancestry is now permanently latched.
        asyncQueue[0].cb(null, validPsTable, "");

        now += 60000;
        const recovered = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1);
        assert.strictEqual(asyncQueue.length, 1);
        assert.deepStrictEqual(recovered.pidChain, [pid, 7000]);
        assert.strictEqual(recovered.sourcePid, 7000);
      }
    );
  });

  it("parses Windows PowerShell snapshot JSON and caches ancestry for process lifetime", () => {
    let now = 1000;
    const pid = process.pid;
    let syncCalls = 0;

    const winJson = JSON.stringify([
      { ProcessId: pid, ParentProcessId: 8000, Name: "node.exe" },
      { ProcessId: 8000, ParentProcessId: 7000, Name: "WindowsTerminal.exe" },
      { ProcessId: 7000, ParentProcessId: 500, Name: "explorer.exe" },
    ]);

    withPatchedRuntimeEnv(
      {
        platform: "win32",
        now: () => now,
        execFileSync: (file) => {
          syncCalls += 1;
          assert.strictEqual(file, "powershell.exe");
          return winJson;
        },
        execFile: () => {
          throw new Error("unexpected async call");
        },
      },
      () => {
        const runtime = loadFreshRuntime();
        const first = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1);
        assert.deepStrictEqual(first.pidChain, [pid, 8000, 7000]);
        assert.strictEqual(first.sourcePid, 8000);

        now += 30000;
        const second = runtime.getProcessMetadata(piCore);
        assert.strictEqual(syncCalls, 1, "Windows ancestry must stay cached past 2000ms");
        assert.deepStrictEqual(second.pidChain, [pid, 8000, 7000]);
        assert.strictEqual(second.sourcePid, 8000);
      }
    );
  });

  it("ignores null, non-object, and non-positive PID entries in Windows snapshots without throwing", () => {
    const pid = process.pid;

    // 1. Top-level JSON null returns fallback [process.pid] without throwing.
    withPatchedRuntimeEnv(
      {
        platform: "win32",
        execFileSync: () => "null",
        execFile: () => {
          throw new Error("unexpected async call");
        },
      },
      () => {
        const runtime = loadFreshRuntime();
        const meta = runtime.getProcessMetadata(piCore);
        assert.deepStrictEqual(meta.pidChain, [pid]);
        assert.strictEqual(meta.sourcePid, undefined);
      }
    );

    // 2. Mixed array with null, primitives, zero/negative PIDs, and valid entries.
    const mixedWinJson = JSON.stringify([
      null,
      "unexpected-string",
      42,
      false,
      { ProcessId: 0, ParentProcessId: 0, Name: "System Idle Process" },
      { ProcessId: -10, ParentProcessId: 1, Name: "negative.exe" },
      { ProcessId: "NaN", ParentProcessId: 1, Name: "nan.exe" },
      { ProcessId: pid, ParentProcessId: 8000, Name: "node.exe" },
      { ProcessId: 8000, ParentProcessId: 7000, Name: "WindowsTerminal.exe" },
      { ProcessId: 7000, ParentProcessId: 500, Name: "explorer.exe" },
    ]);

    withPatchedRuntimeEnv(
      {
        platform: "win32",
        execFileSync: () => mixedWinJson,
        execFile: () => {
          throw new Error("unexpected async call");
        },
      },
      () => {
        const runtime = loadFreshRuntime();
        const meta = runtime.getProcessMetadata(piCore);
        assert.deepStrictEqual(meta.pidChain, [pid, 8000, 7000]);
        assert.strictEqual(meta.sourcePid, 8000);
      }
    );
  });

  it("warms metadata in attachExtension only after core.attach succeeds and skips non-interactive CLI modes", () => {
    const origArgv = process.argv;

    try {
      // 1. Non-interactive CLI invocations (-p, --print, --mode json, --mode rpc) must not spawn.
      for (const cliArgs of [
        ["node", "pi", "-p", "hello"],
        ["node", "pi", "--print", "hello"],
        ["node", "pi", "--mode", "json"],
        ["node", "pi", "--mode", "rpc"],
        ["node", "pi", "--mode=json"],
      ]) {
        process.argv = cliArgs;
        const spawned = [];
        let attachCalls = 0;

        withPatchedRuntimeEnv(
          {
            platform: "linux",
            env: { TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%4" },
            execFileSync: () => {
              throw new Error("unexpected sync call");
            },
            execFile: (file, args) => {
              spawned.push({ file, args });
            },
          },
          () => {
            const runtime = loadFreshRuntime();
            const fakeCore = {
              attach() {
                attachCalls += 1;
              },
              parseMode: piCore.parseMode,
              shouldReport: piCore.shouldReport,
              buildPayload: piCore.buildPayload,
            };
            runtime.attachExtension({ on() {} }, fakeCore);
          }
        );

        assert.strictEqual(attachCalls, 1, `core.attach must still run for ${cliArgs.join(" ")}`);
        assert.strictEqual(
          spawned.length,
          0,
          `no background subprocesses should spawn for non-interactive args: ${cliArgs.join(" ")}`
        );
      }

      // 2. Interactive invocation runs core.attach BEFORE spawning async warm-up.
      process.argv = ["node", "pi"];
      const order = [];
      withPatchedRuntimeEnv(
        {
          platform: "linux",
          execFileSync: () => {
            throw new Error("unexpected sync call");
          },
          execFile: (file) => {
            order.push(`execFile:${file}`);
          },
        },
        () => {
          const runtime = loadFreshRuntime();
          const fakeCore = {
            attach() {
              order.push("core.attach");
            },
            parseMode: piCore.parseMode,
            shouldReport: piCore.shouldReport,
            buildPayload: piCore.buildPayload,
          };
          runtime.attachExtension({ on() {} }, fakeCore);
        }
      );
      assert.deepStrictEqual(order, ["core.attach", "execFile:ps"]);

      // 3. If core.attach throws, warm-up must not spawn any background subprocesses.
      const spawnedAfterThrow = [];
      withPatchedRuntimeEnv(
        {
          platform: "linux",
          execFileSync: () => {
            throw new Error("unexpected sync call");
          },
          execFile: (file) => {
            spawnedAfterThrow.push(file);
          },
        },
        () => {
          const runtime = loadFreshRuntime();
          const throwingCore = {
            attach() {
              throw new Error("attach failed");
            },
            parseMode: piCore.parseMode,
          };
          assert.throws(() => runtime.attachExtension({}, throwingCore), /attach failed/);
        }
      );
      assert.strictEqual(spawnedAfterThrow.length, 0);
    } finally {
      process.argv = origArgv;
    }
  });
});
