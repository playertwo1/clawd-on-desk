"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createSessionHistoryRuntime,
  RESUME_CONFIRMATION_MS,
} = require("../src/session-history-runtime");
const { recordSessionHistoryFromStateBody } = require("../hooks/session-history");
const { launchClaudeSession } = require("../src/launch-claude");

describe("session history resume owner", () => {
  let root, clock, sessions, enabled, launches, runtime, payload;
  const identity = { agentId: "claude-code", sessionId: "saved-session" };
  function makeRuntime(launcher = async () => ({ ok: true })) {
    return createSessionHistoryRuntime({
      getSessions: () => sessions,
      isAgentEnabled: () => enabled,
      launchClaudeSession: (...args) => {
        launches.push(args);
        return launcher(...args);
      },
      now: () => clock,
      historyOptions: {
        historyDir: path.join(root, "history"),
        claudeProjectsDir: path.join(root, "claude-projects"),
        now: clock,
      },
    });
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-resume-owner-"));
    clock = Date.now();
    enabled = true;
    sessions = new Map();
    launches = [];
    const recorded = recordSessionHistoryFromStateBody(
      {
        agent_id: identity.agentId,
        session_id: identity.sessionId,
        event: "UserPromptSubmit",
        state: "working",
        cwd: root,
      },
      { historyDir: path.join(root, "history"), eventAt: clock, env: {} }
    );
    payload = { agentId: identity.agentId, historyKey: recorded.record.historyKey };
    runtime = makeRuntime();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("propagates the real launcher's all-terminals-failed result", async () => {
    runtime = makeRuntime((mode, cwd, id, profile) =>
      launchClaudeSession(
        mode,
        cwd,
        id,
        {
          platform: () => "win32",
          findClaudeCmd: async () => "claude",
          tryLaunch: async () => ({ ok: false, error: new Error("ENOENT") }),
        },
        profile
      )
    );
    assert.deepEqual(await runtime.resume(payload), {
      status: "error",
      reason: "launch-failed",
      message: "ENOENT",
    });
    assert.equal((await runtime.getHistory())[0].resumePending, false);
    await runtime.resume(payload);
    assert.equal(launches.length, 2, "known failure permits a deliberate retry");
  });

  it("coalesces concurrent requests, retains submission across page reloads, then observes live state", async () => {
    let finish;
    let launched;
    const launchedPromise = new Promise((resolve) => {
      launched = resolve;
    });
    runtime = makeRuntime(() => {
      launched();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const first = runtime.resume(payload);
    const second = runtime.resume(payload);
    await launchedPromise;
    assert.equal(launches.length, 1);
    assert.equal((await runtime.getHistory())[0].resumePending, true);
    finish({ ok: true });
    const result = await first;
    assert.deepEqual(result, { status: "submitted", retryAt: clock + RESUME_CONFIRMATION_MS });
    assert.deepEqual(await second, result);
    assert.deepEqual(await runtime.resume(payload), result);
    assert.equal(launches.length, 1);
    assert.equal(
      (await runtime.getHistory())[0].resumePending,
      true,
      "a new Dashboard sees main's pending state"
    );
    sessions.set("live", {
      agentId: identity.agentId,
      rawSessionId: identity.sessionId,
      profileId: "local",
    });
    assert.deepEqual(await runtime.getHistory(), []);
    assert.deepEqual(await runtime.resume(payload), { status: "already-running" });
    assert.equal(launches.length, 1);
    sessions.clear();
    assert.equal((await runtime.getHistory())[0].resumePending, false);
  });

  it("allows only an explicit retry after the confirmation window", async () => {
    await runtime.resume(payload);
    clock += RESUME_CONFIRMATION_MS + 1;
    assert.equal((await runtime.getHistory())[0].resumePending, false);
    assert.equal(launches.length, 1, "expiry never starts a terminal");
    await runtime.resume(payload);
    assert.equal(launches.length, 2);
  });

  it("blocks disabled/uninstalled agents both at request and dispatch", async () => {
    enabled = false;
    assert.equal((await runtime.resume(payload)).reason, "agent-unavailable");
    enabled = true;
    const requested = runtime.resume(payload);
    enabled = false;
    assert.equal((await requested).reason, "agent-unavailable");
    assert.equal(launches.length, 0);
  });

  it("does not confuse a remote, WSL or other-agent raw ID with local Claude", async () => {
    for (const extra of [
      { profileId: "ssh-one" },
      { host: "server" },
      { wslDistro: "Ubuntu" },
      { agentId: "codex" },
    ]) {
      sessions.set("other", {
        agentId: "claude-code",
        rawSessionId: identity.sessionId,
        profileId: "local",
        ...extra,
      });
      assert.equal((await runtime.getHistory()).length, 1);
    }
  });

  it("refuses absent targets, foreign agents and missing project folders", async () => {
    assert.equal(
      (await runtime.resume({ ...payload, historyKey: "0".repeat(32) })).reason,
      "unresolvable"
    );
    assert.equal(
      (await runtime.resume({ ...payload, agentId: "codex" })).reason,
      "agent-unavailable"
    );
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    recordSessionHistoryFromStateBody(
      {
        agent_id: identity.agentId,
        session_id: identity.sessionId,
        event: "PreToolUse",
        state: "working",
        cwd: project,
      },
      { historyDir: path.join(root, "history"), eventAt: clock + 1, env: {} }
    );
    fs.rmdirSync(project);
    assert.equal((await runtime.resume(payload)).reason, "unresolvable");
    assert.equal(launches.length, 0);
  });

  it("serializes identical raw session ids across Claude profiles because live identity cannot distinguish them", async () => {
    const customConfigDir = path.join(root, "custom-claude");
    const custom = recordSessionHistoryFromStateBody(
      {
        agent_id: identity.agentId,
        session_id: identity.sessionId,
        event: "UserPromptSubmit",
        state: "working",
        cwd: root,
      },
      {
        historyDir: path.join(root, "history"),
        eventAt: clock + 1,
        env: { CLAUDE_CONFIG_DIR: customConfigDir },
      }
    );
    const rows = await runtime.getHistory();
    assert.equal(rows.length, 2);
    const customPayload = { agentId: identity.agentId, historyKey: custom.record.historyKey };

    const [defaultResult, customResult] = await Promise.all([
      runtime.resume(payload),
      runtime.resume(customPayload),
    ]);

    assert.deepEqual(defaultResult, customResult);
    assert.equal(defaultResult.status, "submitted");
    assert.equal(launches.length, 1);
    // Both requests resolve their target from disk first, so either profile may win;
    // the contract is a single launch that uses one of the two recorded profiles.
    const launchedProfile = launches[0][3];
    assert.deepEqual(
      launchedProfile,
      launchedProfile.kind === "custom"
        ? { kind: "custom", configDir: customConfigDir }
        : { kind: "default", configDir: null }
    );
    assert.deepEqual(
      (await runtime.getHistory()).map((row) => row.resumePending),
      [true, true]
    );
  });

  it("coalesces concurrent getHistory() calls and excludes sessions that become live mid-flight", async (t) => {
    const historyDir = path.resolve(path.join(root, "history"));
    const realReaddir = fs.promises.readdir;
    let historyReads = 0;
    let releaseRead;
    let readStarted;
    const readStartedPromise = new Promise((resolve) => {
      readStarted = resolve;
    });

    t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
      if (path.resolve(String(dir)) === historyDir) {
        historyReads += 1;
        readStarted();
        await new Promise((resolve) => {
          releaseRead = resolve;
        });
      }
      return realReaddir(dir, ...args);
    });

    const first = runtime.getHistory();
    await readStartedPromise;
    const second = runtime.getHistory();

    // Session becomes live while disk I/O is still in flight.
    sessions.set("live", {
      agentId: identity.agentId,
      rawSessionId: identity.sessionId,
      profileId: "local",
    });

    releaseRead();
    const [rowsA, rowsB] = await Promise.all([first, second]);
    assert.equal(historyReads, 1, "concurrent getHistory calls must share one scan");
    assert.deepEqual(rowsA, [], "newly live session must not be returned as resumable");
    assert.deepEqual(rowsB, [], "coalesced caller must also exclude newly live session");
  });

  it("queues at most one trailing refresh when a live session ends during an in-flight scan", async (t) => {
    sessions.set("live", {
      agentId: identity.agentId,
      rawSessionId: identity.sessionId,
      profileId: "local",
    });

    const historyDir = path.resolve(path.join(root, "history"));
    const realReaddir = fs.promises.readdir;
    let historyReads = 0;
    let releaseFirstRead;
    let firstReadStarted;
    const firstReadStartedPromise = new Promise((resolve) => {
      firstReadStarted = resolve;
    });

    t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
      if (path.resolve(String(dir)) === historyDir) {
        historyReads += 1;
        if (historyReads === 1) {
          firstReadStarted();
          await new Promise((resolve) => {
            releaseFirstRead = resolve;
          });
        }
      }
      return realReaddir(dir, ...args);
    });

    const first = runtime.getHistory();
    await firstReadStartedPromise;

    // Live session ends while the first scan (which excluded it) is in flight.
    sessions.clear();
    const second = runtime.getHistory();
    const third = runtime.getHistory();

    releaseFirstRead();
    const [rowsFirst, rowsSecond, rowsThird] = await Promise.all([first, second, third]);
    assert.equal(historyReads, 2, "at most one trailing refresh should run");
    assert.deepEqual(rowsFirst, []);
    assert.equal(rowsSecond.length, 1);
    assert.equal(rowsSecond[0].sessionId, identity.sessionId);
    assert.equal(rowsThird.length, 1);
    assert.equal(rowsThird[0].sessionId, identity.sessionId);
  });
});
