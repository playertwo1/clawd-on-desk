"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { once } = require("node:events");

const {
  LEGACY_HISTORY_VERSION,
  HISTORY_VERSION,
  HISTORY_FILE_PREFIX,
  PRUNE_MARKER_FILE,
  MAX_HISTORY_AGE_MS,
  MAX_HISTORY_FILES,
  REFRESH_INTERVAL_MS,
  PRUNE_INTERVAL_MS,
  getHistoryFilePath,
  getBootApproxAt,
  isSameBoot,
  readHistoryFile,
  pruneHistoryFiles,
  recordSessionHistoryFromStateBody,
  loadSessionHistory,
  loadSessionHistoryAsync,
} = require("../hooks/session-history");
const {
  updateRecoveryLeaseFromStateBody,
  loadActiveRecoveryLeases,
  acquireLeaseLock,
  releaseLeaseLock,
} = require("../hooks/session-recovery-lease");

describe("durable session history", () => {
  let historyDir;
  const T0 = 1_700_000_000_000;

  beforeEach(() => {
    historyDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-session-history-"));
  });

  afterEach(() => {
    fs.rmSync(historyDir, { recursive: true, force: true });
  });

  // Boot clocks are supplied explicitly so "the machine restarted" is a fact
  // of the fixture rather than of the machine running the suite. Each helper
  // names the boot its event belongs to; BOOT_B is a later, separate boot.
  const BOOT_A = T0 - 3_600_000;
  const BOOT_B = T0 + 600_000;

  function body(overrides = {}) {
    return {
      agent_id: "claude-code",
      session_id: "session-alpha",
      event: "UserPromptSubmit",
      state: "thinking",
      agent_pid: process.pid,
      source_pid: process.pid,
      cwd: "/work/project",
      session_title: "Refactor the lease store",
      ...overrides,
    };
  }

  // A write that happened at `eventAt`, during the boot that started at `boot`.
  function writeOpts(eventAt, boot = BOOT_A, extra = {}) {
    return { historyDir, eventAt, uptime: () => (eventAt - boot) / 1000, env: {}, ...extra };
  }

  // A read taken at `now`, while running the boot that started at `boot`.
  function readOpts(now, boot = BOOT_A, extra = {}) {
    return { historyDir, now, uptime: () => (now - boot) / 1000, ...extra };
  }

  function readOne(sessionId = "session-alpha") {
    const filePath = getHistoryFilePath("claude-code", sessionId, { historyDir });
    return readHistoryFile(filePath);
  }

  describe("recording", () => {
    it("separates identical Claude session ids by recorded profile provenance", () => {
      const customConfigDir = path.join(historyDir, "custom-claude");
      const defaultResult = recordSessionHistoryFromStateBody(
        body(),
        writeOpts(T0, BOOT_A, {
          env: {},
        })
      );
      const customResult = recordSessionHistoryFromStateBody(
        body(),
        writeOpts(T0 + 1, BOOT_A, {
          env: { CLAUDE_CONFIG_DIR: customConfigDir },
        })
      );

      assert.equal(defaultResult.written, true);
      assert.equal(customResult.written, true);
      assert.notEqual(defaultResult.filePath, customResult.filePath);
      assert.notEqual(defaultResult.record.historyKey, customResult.record.historyKey);
      assert.deepEqual(defaultResult.record.profile, { kind: "default", configDir: null });
      assert.deepEqual(customResult.record.profile, { kind: "custom", configDir: customConfigDir });
      assert.equal(loadSessionHistory(readOpts(T0 + 10)).length, 2);
    });

    it("refuses invalid custom Claude profile provenance before writing", () => {
      for (const configDir of ["relative/profile", "bad\nprofile", "x".repeat(1025)]) {
        const result = recordSessionHistoryFromStateBody(
          body(),
          writeOpts(T0, BOOT_A, {
            env: { CLAUDE_CONFIG_DIR: configDir },
          })
        );
        assert.equal(result.written, false);
        assert.equal(result.reason, "invalid-profile");
      }
      assert.equal(fs.readdirSync(historyDir).length, 0);
    });

    it("rejects path-bearing session IDs and never persists prompt-derived titles", () => {
      for (const session_id of ["../private", "a/b", "a\\b"]) {
        assert.equal(
          recordSessionHistoryFromStateBody(body({ session_id }), writeOpts(T0)).written,
          false
        );
      }
      assert.equal(fs.readdirSync(historyDir).length, 0);
      recordSessionHistoryFromStateBody(
        body({ session_title: "secret prompt", session_title_from_prompt: true }),
        writeOpts(T0)
      );
      assert.equal(readOne().title, null);
    });

    it("persists an unmarked formal title such as an AI title (#1125)", () => {
      recordSessionHistoryFromStateBody(body({ session_title: "Generated Title" }), writeOpts(T0));
      assert.equal(readOne().title, "Generated Title");
    });

    it("makes a terminal event win same-millisecond late active traffic", () => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      recordSessionHistoryFromStateBody(
        body({ event: "SessionEnd", state: "sleeping" }),
        writeOpts(T0 + 1000)
      );
      const stale = recordSessionHistoryFromStateBody(
        body({ state: "working" }),
        writeOpts(T0 + 1000)
      );
      assert.equal(stale.reason, "older-event");
      assert.equal(readOne().endedAt, T0 + 1000);
      recordSessionHistoryFromStateBody(body({ state: "working" }), writeOpts(T0 + 1001));
      assert.equal(readOne().endedAt, null, "later real activity may resume the conversation");
    });

    it("serializes overlapping writers so an older read cannot erase SessionEnd", {
      timeout: 10_000,
    }, async (t) => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      const signal = new SharedArrayBuffer(4);
      const workerCode = `
        const { parentPort, workerData: d } = require('node:worker_threads');
        const fs = require('node:fs');
        const history = require(d.module);
        const file = history.getHistoryFilePath('claude-code', 'session-alpha', d.opts);
        const read = fs.readFileSync;
        let paused = false;
        fs.readFileSync = function(p, ...args) {
          const value = read.call(this, p, ...args);
          if (d.pause && p === file && !paused) {
            paused = true;
            parentPort.postMessage('read');
            Atomics.wait(new Int32Array(d.signal), 0, 0, 5000);
          }
          return value;
        };
        const rename = fs.renameSync;
        let reported = false;
        fs.renameSync = function(from, to) {
          try { return rename.call(this, from, to); }
          catch (err) {
            if (!d.pause && to === file + '.lock' && !reported) {
              reported = true;
              parentPort.postMessage('contending');
            }
            throw err;
          }
        };
        const result = history.recordSessionHistoryFromStateBody(d.body, d.opts);
        parentPort.postMessage(result);
      `;
      const makeWorker = (pause) =>
        new Worker(workerCode, {
          eval: true,
          workerData: {
            module: require.resolve("../hooks/session-history"),
            signal,
            pause,
            opts: { historyDir, eventAt: T0 + (pause ? 1000 : 2000), env: {} },
            body: body(pause ? { state: "working" } : { event: "SessionEnd", state: "sleeping" }),
          },
        });
      const older = makeWorker(true);
      t.after(() => older.terminate());
      assert.equal((await once(older, "message"))[0], "read");
      const newer = makeWorker(false);
      t.after(() => newer.terminate());
      assert.equal((await once(newer, "message"))[0], "contending");
      const olderDone = once(older, "message");
      const newerDone = once(newer, "message");
      Atomics.store(new Int32Array(signal), 0, 1);
      Atomics.notify(new Int32Array(signal), 0);
      assert.equal((await olderDone)[0].written, true);
      assert.equal((await newerDone)[0].written, true);
      assert.equal(readOne().endedAt, T0 + 2000);
      assert.equal(readOne().lastEventAt, T0 + 2000.5);
    });
    it("writes a pointer row and never conversation content", () => {
      const result = recordSessionHistoryFromStateBody(
        body({ assistant_last_output: "secret reply", prompt: "secret prompt" }),
        writeOpts(T0)
      );
      assert.equal(result.written, true);

      const record = readOne();
      assert.equal(record.sessionId, "session-alpha");
      assert.equal(record.cwd, "/work/project");
      assert.equal(record.title, "Refactor the lease store");
      assert.equal(record.lastState, "thinking");
      assert.equal(record.endedAt, null);

      const raw = fs.readFileSync(result.filePath, "utf8");
      assert.ok(!raw.includes("secret reply"));
      assert.ok(!raw.includes("secret prompt"));
    });

    it("stores files 0600 inside a 0700 directory", function () {
      if (process.platform === "win32") return; // POSIX mode bits only
      const { filePath } = recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(historyDir).mode & 0o777, 0o700);
    });

    it("debounces repeat events but always takes a changed title or state", () => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));

      const repeat = recordSessionHistoryFromStateBody(
        body(),
        writeOpts(T0 + REFRESH_INTERVAL_MS - 1)
      );
      assert.equal(repeat.written, false);
      assert.equal(repeat.reason, "debounced");

      const renamed = recordSessionHistoryFromStateBody(
        body({ session_title: "Now something else" }),
        writeOpts(T0 + 1)
      );
      assert.equal(renamed.written, true, "an identity change must bypass the debounce");

      const later = recordSessionHistoryFromStateBody(
        body(),
        writeOpts(T0 + REFRESH_INTERVAL_MS + 1)
      );
      assert.equal(later.written, true, "the debounce window must expire");
    });

    it("keeps the original firstSeenAt across updates", () => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      recordSessionHistoryFromStateBody(body({ state: "working" }), writeOpts(T0 + 60_000));
      const record = readOne();
      assert.equal(record.firstSeenAt, T0);
      assert.equal(record.lastEventAt, T0 + 60_000);
    });

    it("ignores out-of-order events", () => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0 + 10_000));
      const stale = recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      assert.equal(stale.written, false);
      assert.equal(stale.reason, "older-event");
      assert.equal(readOne().lastEventAt, T0 + 10_000);
    });

    it("marks a clean ending and clears it when the session speaks again", () => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));

      recordSessionHistoryFromStateBody(
        body({ event: "SessionEnd", state: "idle" }),
        writeOpts(T0 + 1000)
      );
      assert.equal(readOne().endedAt, T0 + 1000);

      recordSessionHistoryFromStateBody(
        body({ event: "UserPromptSubmit", state: "working" }),
        writeOpts(T0 + 2000)
      );
      assert.equal(readOne().endedAt, null, "a resumed session is not an ended one");
    });

    it("keeps a completed turn ended when Claude sends a trailing SubagentStop (#1060)", () => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      recordSessionHistoryFromStateBody(
        body({ event: "Stop", state: "attention" }),
        writeOpts(T0 + 1000)
      );
      const ended = readOne();
      assert.equal(ended.endedAt, T0 + 1000);

      const trailing = recordSessionHistoryFromStateBody(
        body({ event: "SubagentStop", state: "working" }),
        writeOpts(T0 + 4000)
      );
      assert.equal(trailing.written, false);
      assert.equal(trailing.reason, "no-active-evidence");
      assert.deepEqual(readOne(), ended);
    });

    it("never starts a history row from a SubagentStop alone (#1060)", () => {
      const result = recordSessionHistoryFromStateBody(
        body({ event: "SubagentStop", state: "working" }),
        writeOpts(T0)
      );
      assert.equal(result.reason, "no-active-evidence");
      assert.equal(readOne(), null);
    });

    it("still settles juggling to working when a subagent stops mid-turn (#1060)", () => {
      recordSessionHistoryFromStateBody(
        body({ event: "SubagentStart", state: "juggling" }),
        writeOpts(T0)
      );
      recordSessionHistoryFromStateBody(
        body({ event: "SubagentStop", state: "working" }),
        writeOpts(T0 + 1000)
      );
      const row = readOne();
      assert.equal(row.lastState, "working");
      assert.equal(row.endedAt, null);
      // A SubagentStop only settles the turn; it never advances the clock
      // (#1060 follow-up).
      assert.equal(row.lastEventAt, T0);
    });

    it("does not let a trailing SubagentStop advance the history clock (#1060 follow-up)", () => {
      const cases = [
        {
          sessionId: "history-thinking",
          start: { event: "UserPromptSubmit", state: "thinking" },
          stopAt: T0 + 1000,
        },
        {
          sessionId: "history-juggling",
          start: { event: "SubagentStart", state: "juggling" },
          stopAt: T0 + 1000,
        },
        {
          sessionId: "history-refresh-passed",
          start: { event: "PreToolUse", state: "working" },
          stopAt: T0 + 40_000,
        },
      ];
      for (const { sessionId, start, stopAt } of cases) {
        recordSessionHistoryFromStateBody(body({ session_id: sessionId, ...start }), writeOpts(T0));
        // The SubagentStop hook process wins the write race, but Stop is the
        // newer event; a settled row must not make Stop look stale.
        recordSessionHistoryFromStateBody(
          body({ session_id: sessionId, event: "SubagentStop", state: "working" }),
          writeOpts(stopAt + 1700)
        );
        const stop = recordSessionHistoryFromStateBody(
          body({ session_id: sessionId, event: "Stop", state: "attention" }),
          writeOpts(stopAt)
        );
        assert.equal(stop.written, true, sessionId);
        const row = readOne(sessionId);
        assert.equal(row.endedAt, stopAt, sessionId);
        assert.equal(row.lastEventAt, stopAt + 0.5, sessionId);
      }
    });

    it("only settles a juggling history row on a trailing SubagentStop (#1060 follow-up)", () => {
      const sessionId = "history-settle-only-juggling";
      recordSessionHistoryFromStateBody(
        body({ session_id: sessionId, event: "Stop", state: "attention" }),
        writeOpts(T0)
      );
      recordSessionHistoryFromStateBody(
        body({ session_id: sessionId, event: "UserPromptSubmit", state: "thinking" }),
        writeOpts(T0 + 1000)
      );
      const filePath = getHistoryFilePath("claude-code", sessionId, { historyDir });
      const bytesBefore = fs.readFileSync(filePath);

      const trailing = recordSessionHistoryFromStateBody(
        body({ session_id: sessionId, event: "SubagentStop", state: "working" }),
        writeOpts(T0 + 2000)
      );
      assert.deepEqual(trailing, { written: false, reason: "nothing-to-settle" });
      assert.deepEqual(fs.readFileSync(filePath), bytesBefore);
      assert.equal(readOne(sessionId).lastState, "thinking");

      const startOnly = "history-session-start-only";
      recordSessionHistoryFromStateBody(
        body({ session_id: startOnly, event: "SessionStart", state: "sleeping" }),
        writeOpts(T0)
      );
      const startPath = getHistoryFilePath("claude-code", startOnly, { historyDir });
      assert.equal(readHistoryFile(startPath).lastState, null);
      const startBytes = fs.readFileSync(startPath);
      const settledStart = recordSessionHistoryFromStateBody(
        body({ session_id: startOnly, event: "SubagentStop", state: "working" }),
        writeOpts(T0 + 1000)
      );
      assert.deepEqual(settledStart, { written: false, reason: "nothing-to-settle" });
      assert.deepEqual(fs.readFileSync(startPath), startBytes);
    });

    it("records a debounce Stop as the end of the turn (#1060 follow-up)", () => {
      recordSessionHistoryFromStateBody(
        body({ event: "PreToolUse", state: "working" }),
        writeOpts(T0)
      );
      recordSessionHistoryFromStateBody(
        body({
          event: "Stop",
          state: "attention",
          background_tasks_count: 1,
          assistant_last_output: "finished",
        }),
        writeOpts(T0 + 1000)
      );
      const ended = readOne();
      assert.equal(ended.endedAt, T0 + 1000);
      assert.equal(ended.lastState, "working");
      assert.equal(ended.lastEventAt, T0 + 1000.5);

      const rows = loadSessionHistory(readOpts(BOOT_B + 60_000, BOOT_B));
      assert.equal(rows[0].interrupted, false);

      recordSessionHistoryFromStateBody(
        body({ event: "PreToolUse", state: "working" }),
        writeOpts(T0 + 2000)
      );
      assert.equal(readOne().endedAt, null, "later real activity resumes the conversation");
    });

    it("never treats a held Stop as an ended turn (#1060 follow-up)", () => {
      const holds = [
        { stop_hook_active: true },
        { session_crons_count: 1 },
        { background_tasks_count: 1 },
        {
          background_tasks_count: 1,
          background_subagents_count: 1,
          assistant_last_output: "parent finished",
        },
      ];
      holds.forEach((fields, index) => {
        const sessionId = `history-hold-${index}`;
        recordSessionHistoryFromStateBody(
          body({ session_id: sessionId, event: "PreToolUse", state: "working" }),
          writeOpts(T0 + index * 1000)
        );
        recordSessionHistoryFromStateBody(
          body({ session_id: sessionId, event: "Stop", state: "attention", ...fields }),
          writeOpts(T0 + 500 + index * 1000)
        );
        assert.equal(readOne(sessionId).endedAt, null, sessionId);
      });
      const rows = loadSessionHistory(readOpts(BOOT_B + 60_000, BOOT_B));
      assert.equal(rows.length, holds.length);
      assert.equal(
        rows.every((row) => row.interrupted === true),
        true
      );
    });

    it("refuses headless runs, foreign agents, and remote filesystems", () => {
      const cases = [
        [body({ headless: true }), "headless"],
        [body({ agent_id: "codex" }), "unsupported"],
        [body({ session_id: "default" }), "unsupported"],
        [body({ wsl_distro: "Ubuntu" }), "remote-filesystem"],
      ];
      for (const [payload, reason] of cases) {
        const result = recordSessionHistoryFromStateBody(payload, writeOpts(T0));
        assert.equal(result.written, false);
        assert.equal(result.reason, reason);
      }
      assert.equal(fs.readdirSync(historyDir).length, 0);
    });
  });

  describe("surviving a restart", () => {
    // The regression this store exists for. The lease is liveness-scoped, so
    // the first load after a reboot unlinks it; history must not follow.
    it("keeps the row that loadActiveRecoveryLeases erases after a reboot", () => {
      const deadPid = 2 ** 22; // certainly not running
      const payload = body({ agent_pid: deadPid, source_pid: deadPid });

      updateRecoveryLeaseFromStateBody(payload, {
        recoveryDir: historyDir,
        eventAt: T0,
        platform: "linux",
        getProcessStartIdentities: (pids) =>
          new Map(pids.filter(Boolean).map((p) => [p, `linux:${p}`])),
      });
      recordSessionHistoryFromStateBody(payload, writeOpts(T0));

      // Reboot: the PID is gone, so the lease loader deletes its evidence.
      const leases = loadActiveRecoveryLeases({ recoveryDir: historyDir, now: T0 + 1000 });
      assert.equal(leases.length, 0, "the lease must not survive a dead PID");

      const history = loadSessionHistory(readOpts(BOOT_B + 60_000, BOOT_B));
      assert.equal(history.length, 1, "history must outlive the process it describes");
      assert.equal(history[0].sessionId, "session-alpha");
      assert.equal(history[0].cwd, "/work/project");
      assert.equal(history[0].interrupted, true);
    });

    it("calls a session interrupted only when it never ended and the box rebooted", () => {
      // Same boot, still open -> the lease store owns this one, not history.
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      let rows = loadSessionHistory(readOpts(T0 + 1000, BOOT_A));
      assert.equal(rows[0].interrupted, false);

      // Rebooted since -> nothing got the chance to write an ending.
      rows = loadSessionHistory(readOpts(BOOT_B + 60_000, BOOT_B));
      assert.equal(rows[0].interrupted, true);

      // Ended cleanly, then rebooted -> not interrupted, just history.
      recordSessionHistoryFromStateBody(
        body({ event: "SessionEnd", state: "idle" }),
        writeOpts(T0 + 2000)
      );
      rows = loadSessionHistory(readOpts(BOOT_B + 60_000, BOOT_B));
      assert.equal(rows[0].interrupted, false);
    });

    it("derives boot identity without spawning a process", () => {
      const boot = getBootApproxAt({ now: T0, uptime: () => 600 });
      assert.equal(boot, T0 - 600_000);
      // Whole-second uptime and NTP steps make exact equality wrong.
      assert.ok(isSameBoot(boot, boot + 4000), "small drift is the same boot");
      assert.ok(!isSameBoot(boot, boot + 3_600_000), "an hour apart is not");
      assert.equal(getBootApproxAt({ now: T0, uptime: () => Number.NaN }), null);
    });
  });

  describe("reading", () => {
    it("ranks interrupted sessions first, then most recent", () => {
      recordSessionHistoryFromStateBody(body({ session_id: "old-open" }), writeOpts(T0));
      recordSessionHistoryFromStateBody(
        body({ session_id: "recent-closed", event: "SessionEnd", state: "idle" }),
        writeOpts(T0 + 5000)
      );
      recordSessionHistoryFromStateBody(
        body({ session_id: "older-closed", event: "SessionEnd", state: "idle" }),
        writeOpts(T0 + 1000)
      );

      const rows = loadSessionHistory(readOpts(BOOT_B + 60_000, BOOT_B));
      assert.deepEqual(
        rows.map((r) => r.sessionId),
        ["old-open", "recent-closed", "older-closed"]
      );
      assert.deepEqual(
        rows.map((r) => r.interrupted),
        [true, false, false]
      );
    });

    it("honours limit and the agent gate", () => {
      for (let i = 0; i < 5; i++) {
        recordSessionHistoryFromStateBody(body({ session_id: `s-${i}` }), writeOpts(T0 + i * 1000));
      }
      const limited = loadSessionHistory(readOpts(T0 + 10_000, BOOT_A, { limit: 2 }));
      assert.equal(limited.length, 2);

      const gated = loadSessionHistory(
        readOpts(T0 + 10_000, BOOT_A, {
          isAgentEnabled: () => false,
        })
      );
      assert.equal(gated.length, 0);
    });

    it("drops rows dated in the future", () => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0 + 600_000));
      const rows = loadSessionHistory(readOpts(T0, BOOT_A));
      assert.equal(rows.length, 0);
    });
  });

  describe("file hygiene", () => {
    it("reclaims only history locks with explicitly dead owners", () => {
      const locks = new Map();
      for (const id of ["dead", "live", "denied", "unknown", "foreign", "ownerless"]) {
        const file = getHistoryFilePath("claude-code", id, { historyDir });
        const lock = acquireLeaseLock(file);
        assert.ok(lock);
        locks.set(id, lock);
      }
      const pids = { dead: 10001, live: 10002, denied: 10003, unknown: 10004 };
      for (const [id, pid] of Object.entries(pids)) {
        fs.writeFileSync(locks.get(id).ownerPath, `${pid}-${T0}-abc123`);
      }
      fs.writeFileSync(locks.get("foreign").ownerPath, "foreign schema");
      fs.unlinkSync(locks.get("ownerless").ownerPath);
      const unrelated = path.join(historyDir, "unrelated.json.lock");
      fs.mkdirSync(unrelated);
      fs.writeFileSync(path.join(unrelated, "owner"), `10001-${T0}-abc123`);
      loadSessionHistory(
        readOpts(T0, BOOT_A, {
          processKill: (pid) => {
            if (pid === pids.live) return;
            throw Object.assign(new Error("probe"), {
              code: pid === pids.dead ? "ESRCH" : pid === pids.denied ? "EPERM" : "EIO",
            });
          },
        })
      );
      assert.ok(!fs.existsSync(locks.get("dead").lockPath));
      for (const id of ["live", "denied", "unknown", "foreign", "ownerless"]) {
        assert.ok(fs.existsSync(locks.get(id).lockPath), id);
      }
      assert.ok(fs.existsSync(unrelated), "history cleanup must remain prefix-scoped");
    });

    it("skips locked rows during pruning and preserves a row refreshed before deletion", (t) => {
      recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      const file = getHistoryFilePath("claude-code", "session-alpha", { historyDir });
      const lock = acquireLeaseLock(file);
      const later = T0 + MAX_HISTORY_AGE_MS + 1;
      try {
        pruneHistoryFiles(historyDir, { now: later });
        assert.ok(fs.existsSync(file));
      } finally {
        releaseLeaseLock(lock);
      }
      const mkdir = fs.mkdirSync;
      let refreshed = false;
      t.mock.method(fs, "mkdirSync", (dir, ...args) => {
        if (!refreshed && String(dir).startsWith(file + ".lock.pending-")) {
          refreshed = true;
          recordSessionHistoryFromStateBody(body({ state: "working" }), writeOpts(later));
        }
        return mkdir(dir, ...args);
      });
      pruneHistoryFiles(historyDir, { now: later });
      assert.equal(readOne().lastEventAt, later);
    });

    it("preserves a juggling row settled mid-prune by a trailing SubagentStop (#1060 follow-up)", (t) => {
      recordSessionHistoryFromStateBody(
        body({ event: "SubagentStart", state: "juggling" }),
        writeOpts(T0)
      );
      const file = getHistoryFilePath("claude-code", "session-alpha", { historyDir });
      const later = T0 + MAX_HISTORY_AGE_MS + 1;
      const mkdir = fs.mkdirSync;
      let settled = false;
      t.mock.method(fs, "mkdirSync", (dir, ...args) => {
        if (!settled && String(dir).startsWith(file + ".lock.pending-")) {
          settled = true;
          // Settles juggling -> working without moving lastEventAt, so a
          // lastEventAt-only re-read would still delete this live row.
          recordSessionHistoryFromStateBody(
            body({ event: "SubagentStop", state: "working" }),
            writeOpts(later)
          );
        }
        return mkdir(dir, ...args);
      });
      pruneHistoryFiles(historyDir, { now: later });
      assert.equal(settled, true);
      assert.ok(fs.existsSync(file), "a concurrently settled row must survive pruning");
      assert.equal(readOne().lastState, "working");
      assert.equal(readOne().lastEventAt, T0);
    });

    it("preserves foreign schema rows on write and during count pruning", () => {
      const result = recordSessionHistoryFromStateBody(body(), writeOpts(T0));
      const foreign = JSON.stringify({ ...result.record, version: HISTORY_VERSION + 1 });
      fs.writeFileSync(result.filePath, foreign);
      assert.equal(
        recordSessionHistoryFromStateBody(body(), writeOpts(T0 + 1000)).reason,
        "invalid-record"
      );
      for (let i = 0; i < 3; i++)
        recordSessionHistoryFromStateBody(body({ session_id: `s-${i}` }), writeOpts(T0 + i));
      assert.equal(pruneHistoryFiles(historyDir, { now: T0 + 1000, maxFiles: 1 }).length, 1);
      assert.equal(fs.readFileSync(result.filePath, "utf8"), foreign);
    });

    it("rejects foreign, oversized, and misfiled records", () => {
      const valid = {
        version: LEGACY_HISTORY_VERSION,
        agentId: "claude-code",
        sessionId: "session-alpha",
        cwd: "/work/project",
        title: "t",
        lastState: "working",
        firstSeenAt: T0,
        lastEventAt: T0,
        endedAt: null,
        bootApproxAt: T0 - 60_000,
      };

      // A record parked under some other session's filename.
      const wrongName = path.join(historyDir, `${HISTORY_FILE_PREFIX}${"0".repeat(32)}.json`);
      fs.writeFileSync(wrongName, JSON.stringify(valid));
      assert.equal(readHistoryFile(wrongName), null);

      const goodPath = getHistoryFilePath("claude-code", "session-alpha", {
        historyDir,
        version: LEGACY_HISTORY_VERSION,
      });
      fs.writeFileSync(goodPath, JSON.stringify({ ...valid, extra: "unexpected" }));
      assert.equal(readHistoryFile(goodPath), null, "unknown keys must be rejected");

      fs.writeFileSync(goodPath, JSON.stringify({ ...valid, version: HISTORY_VERSION + 1 }));
      assert.equal(readHistoryFile(goodPath), null, "a future version must be rejected");

      fs.writeFileSync(goodPath, "{ not json");
      assert.equal(readHistoryFile(goodPath), null);

      fs.writeFileSync(goodPath, JSON.stringify(valid));
      assert.notEqual(readHistoryFile(goodPath), null, "the control case must still read");
    });

    it("prunes owned rows by age and count while preserving unreadable files", () => {
      recordSessionHistoryFromStateBody(body({ session_id: "fresh" }), writeOpts(T0));
      recordSessionHistoryFromStateBody(body({ session_id: "ancient" }), writeOpts(T0));

      const junk = path.join(historyDir, `${HISTORY_FILE_PREFIX}${"f".repeat(32)}.json`);
      fs.writeFileSync(junk, "not a record");

      const wellPastRetention = T0 + MAX_HISTORY_AGE_MS + 1;
      // Only "ancient" is old; re-stamp "fresh" so it stays inside the window.
      recordSessionHistoryFromStateBody(
        body({ session_id: "fresh" }),
        writeOpts(wellPastRetention)
      );
      const kept = pruneHistoryFiles(historyDir, { now: wellPastRetention });
      assert.equal(kept.length, 1);
      assert.ok(fs.existsSync(junk), "an unreadable or foreign file is not safe to delete");

      const survivor = readHistoryFile(path.join(historyDir, kept[0]));
      assert.equal(survivor.sessionId, "fresh");
    });

    it("caps the directory at maxFiles, evicting the oldest", () => {
      for (let i = 0; i < 6; i++) {
        recordSessionHistoryFromStateBody(body({ session_id: `s-${i}` }), writeOpts(T0 + i * 1000));
      }
      const kept = pruneHistoryFiles(historyDir, { now: T0 + 10_000, maxFiles: 3 });
      assert.equal(kept.length, 3);
      const survivors = kept
        .map((name) => readHistoryFile(path.join(historyDir, name)).sessionId)
        .sort();
      assert.deepEqual(survivors, ["s-3", "s-4", "s-5"]);
    });

    it("skips directory scans and other-file reads when updating an existing session within the prune cadence", (t) => {
      for (let i = 0; i < MAX_HISTORY_FILES; i++) {
        recordSessionHistoryFromStateBody(
          body({ session_id: `sess-${i}` }),
          writeOpts(T0 + i * 1000)
        );
      }

      const targetPath = getHistoryFilePath("claude-code", "sess-0", { historyDir });
      const markerPath = path.join(historyDir, PRUNE_MARKER_FILE);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(markerPath).mode & 0o777, 0o600);
      }
      const markerRaw = fs.readFileSync(markerPath, "utf8");
      assert.ok(!markerRaw.includes("sess-0"));
      assert.ok(!markerRaw.includes("Refactor the lease store"));

      const origReadFileSync = fs.readFileSync;
      const origReaddirSync = fs.readdirSync;
      const otherSessionReads = [];
      let dirScans = 0;

      t.mock.method(fs, "readFileSync", (filePath, ...args) => {
        const str = String(filePath);
        if (
          str.startsWith(path.join(historyDir, HISTORY_FILE_PREFIX)) &&
          str.endsWith(".json") &&
          str !== targetPath
        ) {
          otherSessionReads.push(str);
        }
        return origReadFileSync.call(fs, filePath, ...args);
      });
      t.mock.method(fs, "readdirSync", (dirPath, ...args) => {
        if (path.resolve(String(dirPath)) === path.resolve(historyDir)) dirScans++;
        return origReaddirSync.call(fs, dirPath, ...args);
      });

      const updated = recordSessionHistoryFromStateBody(
        body({ session_id: "sess-0", state: "working" }),
        writeOpts(T0 + 500_000)
      );
      assert.equal(updated.written, true);
      assert.equal(dirScans, 0, "existing-session update inside cadence must not scan historyDir");
      assert.deepEqual(
        otherSessionReads,
        [],
        "existing-session update must not read other session files"
      );
    });

    it("triggers age pruning on an existing-session update once the prune interval elapses", () => {
      recordSessionHistoryFromStateBody(body({ session_id: "ancient" }), writeOpts(T0));
      recordSessionHistoryFromStateBody(body({ session_id: "active" }), writeOpts(T0 + 1000));

      const expiredAt = T0 + MAX_HISTORY_AGE_MS + PRUNE_INTERVAL_MS;
      const updated = recordSessionHistoryFromStateBody(
        body({ session_id: "active", state: "working" }),
        writeOpts(expiredAt)
      );
      assert.equal(updated.written, true);
      assert.equal(readOne("ancient"), null, "expired session must be pruned once cadence elapses");
      assert.notEqual(readOne("active"), null);
    });

    it("triggers count pruning when a 201st valid session file is created while preserving foreign and locked files", () => {
      const foreignPath = path.join(historyDir, `${HISTORY_FILE_PREFIX}${"a".repeat(32)}.json`);
      fs.writeFileSync(
        foreignPath,
        JSON.stringify({ version: HISTORY_VERSION + 1, unknown: true })
      );

      for (let i = 0; i < MAX_HISTORY_FILES; i++) {
        recordSessionHistoryFromStateBody(
          body({ session_id: `cap-${i}` }),
          writeOpts(T0 + i * 1000)
        );
      }

      // Lock the oldest session (cap-0) so cap-1 should be evicted instead.
      const lockedPath = getHistoryFilePath("claude-code", "cap-0", { historyDir });
      const lock = acquireLeaseLock(lockedPath);
      try {
        const overflow = recordSessionHistoryFromStateBody(
          body({ session_id: `cap-${MAX_HISTORY_FILES}` }),
          writeOpts(T0 + MAX_HISTORY_FILES * 1000)
        );
        assert.equal(overflow.written, true);
      } finally {
        releaseLeaseLock(lock);
      }

      assert.ok(fs.existsSync(foreignPath), "foreign file must remain untouched");
      assert.ok(fs.existsSync(lockedPath), "locked oldest file must remain untouched");
      assert.equal(readOne("cap-1"), null, "oldest unlocked valid record must be evicted");
      assert.notEqual(readOne(`cap-${MAX_HISTORY_FILES}`), null);

      const validFiles = fs
        .readdirSync(historyDir)
        .filter((name) => name.startsWith(HISTORY_FILE_PREFIX) && name.endsWith(".json"))
        .map((name) => readHistoryFile(path.join(historyDir, name)))
        .filter(Boolean);
      assert.equal(validFiles.length, MAX_HISTORY_FILES);
    });

    it("avoids repeated prune scans when unreadable foreign files push raw count above maxFiles", (t) => {
      for (let i = 0; i < 4; i++) {
        fs.writeFileSync(
          path.join(historyDir, `${HISTORY_FILE_PREFIX}${"b".repeat(31)}${i}.json`),
          "not valid json"
        );
      }
      // First write initializes the marker with ignoredCount=4.
      recordSessionHistoryFromStateBody(
        body({ session_id: "valid-0" }),
        writeOpts(T0, BOOT_A, { maxFiles: 3 })
      );

      const origReadFileSync = fs.readFileSync;
      const readTargets = [];
      t.mock.method(fs, "readFileSync", (filePath, ...args) => {
        const str = String(filePath);
        if (str.startsWith(path.join(historyDir, HISTORY_FILE_PREFIX)) && str.endsWith(".json")) {
          readTargets.push(str);
        }
        return origReadFileSync.call(fs, filePath, ...args);
      });

      // valid-1 and valid-2 push raw count to 6 and 7 (> maxFiles=3), but valid count is <= 3.
      recordSessionHistoryFromStateBody(
        body({ session_id: "valid-1" }),
        writeOpts(T0 + 1000, BOOT_A, { maxFiles: 3 })
      );
      recordSessionHistoryFromStateBody(
        body({ session_id: "valid-2" }),
        writeOpts(T0 + 2000, BOOT_A, { maxFiles: 3 })
      );
      // Neither write should have scanned the foreign files or other valid files.
      assert.equal(
        readTargets.length,
        0,
        "foreign files within budget must not trigger repeated full scans"
      );

      // valid-3 is the 4th valid record (> maxFiles=3), so it must trigger pruning and evict valid-0.
      recordSessionHistoryFromStateBody(
        body({ session_id: "valid-3" }),
        writeOpts(T0 + 3000, BOOT_A, { maxFiles: 3 })
      );
      assert.equal(
        readOne("valid-0"),
        null,
        "oldest valid record must be evicted once valid count exceeds maxFiles"
      );
      assert.notEqual(readOne("valid-3"), null);
    });

    it("reads each surviving file once and hashes it once during loadSessionHistory", (t) => {
      for (let i = 0; i < MAX_HISTORY_FILES; i++) {
        recordSessionHistoryFromStateBody(
          body({ session_id: `load-${i}` }),
          writeOpts(T0 + i * 1000)
        );
      }

      const origReadFileSync = fs.readFileSync;
      const origCreateHash = crypto.createHash;
      let readCount = 0;
      let sha256Count = 0;

      t.mock.method(fs, "readFileSync", (filePath, ...args) => {
        if (String(filePath).startsWith(path.join(historyDir, HISTORY_FILE_PREFIX))) {
          readCount++;
        }
        return origReadFileSync.call(fs, filePath, ...args);
      });
      t.mock.method(crypto, "createHash", (alg, ...args) => {
        if (alg === "sha256") sha256Count++;
        return origCreateHash.call(crypto, alg, ...args);
      });

      const rows = loadSessionHistory(readOpts(T0 + MAX_HISTORY_FILES * 1000 + 1000, BOOT_A));
      assert.equal(rows.length, MAX_HISTORY_FILES);
      assert.equal(
        readCount,
        MAX_HISTORY_FILES,
        "loadSessionHistory must read each surviving file once"
      );
      assert.equal(
        sha256Count,
        MAX_HISTORY_FILES,
        "loadSessionHistory must compute SHA-256 once per file"
      );
    });
  });

  describe("async reading", () => {
    it("matches loadSessionHistory ranking and filters with zero fs.*Sync calls", async (t) => {
      recordSessionHistoryFromStateBody(body({ session_id: "old-open" }), writeOpts(T0));
      recordSessionHistoryFromStateBody(
        body({ session_id: "recent-closed", event: "SessionEnd", state: "idle" }),
        writeOpts(T0 + 5000)
      );
      recordSessionHistoryFromStateBody(
        body({ session_id: "older-closed", event: "SessionEnd", state: "idle" }),
        writeOpts(T0 + 1000)
      );
      recordSessionHistoryFromStateBody(
        body({ session_id: "future-row" }),
        writeOpts(BOOT_B + 600_000)
      );

      const syncCalls = [];
      for (const key of Object.keys(fs)) {
        if (key.endsWith("Sync") && typeof fs[key] === "function") {
          t.mock.method(fs, key, (...args) => {
            syncCalls.push(key);
            throw new Error(`unexpected synchronous fs.${key}(${args[0]})`);
          });
        }
      }

      try {
        const rows = await loadSessionHistoryAsync(readOpts(BOOT_B + 60_000, BOOT_B));
        assert.deepEqual(syncCalls, []);
        assert.deepEqual(
          rows.map((r) => r.sessionId),
          ["old-open", "recent-closed", "older-closed"]
        );
        assert.deepEqual(
          rows.map((r) => r.interrupted),
          [true, false, false]
        );

        const limited = await loadSessionHistoryAsync(
          readOpts(BOOT_B + 60_000, BOOT_B, { limit: 2 })
        );
        assert.equal(limited.length, 2);

        const gated = await loadSessionHistoryAsync(
          readOpts(BOOT_B + 60_000, BOOT_B, {
            isAgentEnabled: () => false,
          })
        );
        assert.equal(gated.length, 0);
      } finally {
        t.mock.restoreAll();
      }
    });

    it("reads each history file once and stays read-only without unlinking or lock cleanup", async (t) => {
      recordSessionHistoryFromStateBody(body({ session_id: "fresh" }), writeOpts(T0));
      recordSessionHistoryFromStateBody(
        body({ session_id: "expired" }),
        writeOpts(T0 - MAX_HISTORY_AGE_MS - 10_000)
      );
      const deadLockFile = getHistoryFilePath("claude-code", "dead-lock", { historyDir });
      const lock = acquireLeaseLock(deadLockFile);
      fs.writeFileSync(lock.ownerPath, `10001-${T0}-abc123`);

      const realReadFile = fs.promises.readFile;
      const readCounts = new Map();
      t.mock.method(fs.promises, "readFile", async (filePath, ...args) => {
        const key = path.resolve(String(filePath));
        readCounts.set(key, (readCounts.get(key) || 0) + 1);
        return realReadFile(filePath, ...args);
      });

      const rows = await loadSessionHistoryAsync(readOpts(T0 + 1000, BOOT_A));
      assert.deepEqual(
        rows.map((r) => r.sessionId),
        ["fresh"]
      );
      // Each of the 2 history files was read exactly once (no double-read from pruning).
      assert.equal(readCounts.size, 2);
      for (const count of readCounts.values()) {
        assert.equal(count, 1);
      }
      // Read-only: expired file and dead lock directory are untouched on disk.
      const expiredPath = getHistoryFilePath("claude-code", "expired", { historyDir });
      assert.ok(fs.existsSync(expiredPath), "async read must not unlink expired history files");
      assert.ok(fs.existsSync(lock.lockPath), "async read must not perform lock cleanup");
    });

    it("rejects symlink history files and directories", {
      skip: process.platform === "win32",
    }, async () => {
      recordSessionHistoryFromStateBody(body({ session_id: "real" }), writeOpts(T0));
      const realFile = getHistoryFilePath("claude-code", "real", { historyDir });
      const linkPath = getHistoryFilePath("claude-code", "linked", { historyDir });
      fs.symlinkSync(realFile, linkPath);

      const rows = await loadSessionHistoryAsync(readOpts(T0 + 1000, BOOT_A));
      assert.deepEqual(
        rows.map((r) => r.sessionId),
        ["real"]
      );
    });
  });
});
