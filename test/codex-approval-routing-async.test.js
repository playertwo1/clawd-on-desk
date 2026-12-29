"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  resolveCodexApprovalRouteAsync,
  clearCodexApprovalRouteCache,
} = require("../src/codex-approval-routing");
const { handleCodexPermission } = require("../src/permission-routes/codex");
const { runBlockingPermissionPipeline } = require("../src/permission-routes/pipeline");
const { collidingFileIds } = require("./helpers/colliding-file-ids");

const SESSION = "01a119d3-1893-7f42-aadc-fa33ca4166a8";
const TURN = "01a119d7-24b5-7010-9da2-d8791ff8a1d1";
const CHUNK_BYTES = 1024 * 1024;
const line = (type, payload) => JSON.stringify({ type, payload });

function responseRecord(bytes) {
  const empty = line("response_item", { type: "message", text: "" });
  return line("response_item", {
    type: "message",
    text: "x".repeat(Math.max(1, bytes - empty.length - 1)),
  });
}

function fixture(t, reviewer = "user", after = [], extra = {}) {
  clearCodexApprovalRouteCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-routing-async-"));
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  const file = path.join(sessions, `rollout-${SESSION}.jsonl`);
  fs.writeFileSync(
    file,
    [
      line("session_meta", { id: SESSION }),
      line("turn_context", {
        turn_id: TURN,
        approvals_reviewer: reviewer,
        approval_policy: "on-request",
      }),
      ...after,
    ].join("\n") + "\n"
  );
  t.after(() => {
    clearCodexApprovalRouteCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const data = {
    session_id: `codex:${SESSION}`,
    turn_id: TURN,
    tool_name: "Bash",
    permission_mode: "default",
    transcript_path: file,
    ...extra,
  };
  return {
    home,
    file,
    data,
    routeAsync: (opts) => resolveCodexApprovalRouteAsync(data, { codexHome: home, ...opts }),
  };
}

function makeFakeRes() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = {};
  res.body = "";
  res.headersSent = false;
  res.writableFinished = false;
  res.destroyed = false;
  res.writeHead = function writeHead(code, headers) {
    this.statusCode = code;
    this.headersSent = true;
    if (headers) this.headers = headers;
  };
  res.end = function end(chunk) {
    if (chunk) this.body += String(chunk);
    this.writableFinished = true;
  };
  res.destroy = function destroy() {
    this.destroyed = true;
    this.emit("close");
  };
  return res;
}

function makeCodexRouteCtx(overrides = {}) {
  const pendingPermissions = [];
  const shown = [];
  const updates = [];
  const res = makeFakeRes();
  const ctx = {
    doNotDisturb: false,
    hideBubbles: false,
    pendingPermissions,
    sessions: new Map(),
    permLog() {},
    isAgentEnabled: () => true,
    isAgentPermissionsEnabled: () => true,
    getCodexPermissionMode: () => "auto",
    updateSession: (...args) => updates.push(args),
    showPermissionBubble: (entry) => shown.push(entry),
    resolvePermissionEntry() {},
    addPendingPermission(entry) {
      pendingPermissions.push(entry);
      return entry;
    },
    removePendingPermission(entry) {
      const idx = pendingPermissions.indexOf(entry);
      if (idx !== -1) pendingPermissions.splice(idx, 1);
    },
    ...overrides.ctx,
  };
  const routeCtx = {
    ctx,
    res,
    data: {
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: `codex:${SESSION}`,
      turn_id: TURN,
      permission_mode: "default",
      tool_name: "Bash",
      tool_input: { command: "echo hi" },
      ...overrides.data,
    },
    agentId: "codex",
    requestHeaders: {},
    remoteProfile: null,
    trustedProfileId: "local",
    trustedDisplayHost: null,
    wslSourced: false,
    codexProfile: null,
    isWinHost: false,
    windowsProcessChainRuntime: null,
    resolveWindowsProcessMetadata: null,
    recordWindowsProcessChainShadow: null,
    recordRequestHookEvent: {
      accepted() {},
      droppedByDisabled() {},
      droppedByDnd() {},
      droppedInvalidAgent() {},
      droppedUnsupported() {},
    },
    sessionAutomationIdentity: Object.freeze({ eligible: false, reason: "test" }),
    resolvePermissionSession: (value) => ({
      sessionId: `local:${value}`,
      profileId: "local",
      rawSessionId: value,
    }),
    trustedSessionFields: (identity) => ({
      profileId: identity.profileId,
      rawSessionId: identity.rawSessionId,
    }),
    deps: {
      addPendingPermission: (c, entry) => c.addPendingPermission(entry),
      removePendingPermission: (c, entry) => c.removePendingPermission(entry),
      applyTerminalSessionOptions() {},
      arePermissionBubblesEnabled: () => true,
      isCodexAutomationClaimShape: () => false,
      isHeadlessPermissionRequest: () => false,
      isInteractiveCodexSubagentPermission: () => false,
      shouldBypassCodexBubble: () => false,
      shouldClaimCodexPermissionForAutomation: () => false,
      shouldInterceptCodexPermission: () => true,
      shouldInterceptCodexPermissionAsync: async () => true,
      shouldMuteCodexNativeNotificationSound: () => false,
      ...overrides.deps,
    },
  };
  return { routeCtx, ctx, res, pendingPermissions, shown, updates };
}

test("resolveCodexApprovalRouteAsync parses each event_msg at most once on cold scan and reads only appended bytes on subsequent calls", async (t) => {
  const unchangedSettings = line("event_msg", {
    type: "thread_settings_applied",
    thread_settings: { approvals_reviewer: "user", approval_policy: "on-request" },
  });
  const f = fixture(t, "user", [
    responseRecord(CHUNK_BYTES / 2),
    unchangedSettings,
    responseRecord(CHUNK_BYTES / 2),
    responseRecord(CHUNK_BYTES / 2),
  ]);

  const parseMock = t.mock.method(JSON, "parse");
  const cold = await f.routeAsync();
  assert.deepEqual(cold, { owner: "clawd", reason: "current-human-reviewer" });

  const eventMsgParses = parseMock.mock.calls.filter((call) =>
    call.arguments[0].includes('"type":"event_msg"')
  );
  assert.equal(eventMsgParses.length, 1, "event_msg must be parsed at most once during cold scan");
  assert.ok(
    parseMock.mock.calls.every((call) => !call.arguments[0].startsWith('{"type":"response_item"')),
    "response_item lines must not be JSON.parsed"
  );

  // Second call on unchanged file: zero opens/reads (cache hit via stat).
  const openMock = t.mock.method(fs.promises, "open");
  const hit = await f.routeAsync();
  assert.deepEqual(hit, { owner: "clawd", reason: "current-human-reviewer" });
  assert.equal(openMock.mock.calls.length, 0, "unchanged cached transcript should not open file");
  openMock.mock.restore();

  // Different turn_id on unchanged file still fails closed without re-reading.
  const wrongTurnData = { ...f.data, turn_id: "other-turn" };
  const wrongTurn = await resolveCodexApprovalRouteAsync(wrongTurnData, { codexHome: f.home });
  assert.deepEqual(wrongTurn, { owner: "codex", reason: "automatic-or-unknown-reviewer" });

  // Append-only growth: read only the newly appended byte range.
  const priorSize = fs.statSync(f.file).size;
  const appended = `${line("response_item", { type: "message", text: "delta" })}\n${unchangedSettings}\n`;
  fs.appendFileSync(f.file, appended);
  const readPositions = [];
  const readLengths = [];
  const origOpen = fs.promises.open;
  t.mock.method(fs.promises, "open", async (...args) => {
    const handle = await origOpen(...args);
    const origRead = handle.read.bind(handle);
    handle.read = async (buf, offset, length, position) => {
      readPositions.push(position);
      readLengths.push(length);
      return origRead(buf, offset, length, position);
    };
    return handle;
  });

  const incremental = await f.routeAsync();
  assert.deepEqual(incremental, { owner: "clawd", reason: "current-human-reviewer" });
  assert.deepEqual(readPositions, [priorSize], "append-only scan must start at previous size");
  assert.deepEqual(
    readLengths,
    [Buffer.byteLength(appended)],
    "append-only scan must read only the newly appended bytes"
  );

  // Appending a reviewer change invalidates activeContext incrementally.
  fs.appendFileSync(
    f.file,
    `${line("event_msg", {
      type: "thread_settings_applied",
      thread_settings: { approvals_reviewer: "auto_review", approval_policy: "on-request" },
    })}\n`
  );
  const invalidated = await f.routeAsync();
  assert.deepEqual(invalidated, { owner: "codex", reason: "automatic-or-unknown-reviewer" });
});

test("resolveCodexApprovalRouteAsync invalidates cache and fails closed on inode replacement, truncation, mid-read writes, and partial trailing lines", async (t) => {
  // 1. Partial trailing JSONL line invalidates cache.
  {
    const f = fixture(t);
    assert.deepEqual(await f.routeAsync(), { owner: "clawd", reason: "current-human-reviewer" });
    fs.appendFileSync(f.file, '{"type":"event_msg"');
    assert.deepEqual(await f.routeAsync(), { owner: "codex", reason: "partial-record" });
    // Completing the line recovers cleanly via cold scan (not stale cache).
    fs.appendFileSync(f.file, ',"payload":{"type":"task_complete","turn_id":"' + TURN + '"}}\n');
    assert.deepEqual(await f.routeAsync(), {
      owner: "codex",
      reason: "automatic-or-unknown-reviewer",
    });
  }

  // 2. File truncation invalidates cache.
  {
    const f = fixture(t, "user", [responseRecord(2048)]);
    assert.deepEqual(await f.routeAsync(), { owner: "clawd", reason: "current-human-reviewer" });
    fs.writeFileSync(
      f.file,
      [
        line("session_meta", { id: SESSION }),
        line("turn_context", {
          turn_id: TURN,
          approvals_reviewer: "auto_review",
          approval_policy: "on-request",
        }),
      ].join("\n") + "\n"
    );
    assert.deepEqual(await f.routeAsync(), {
      owner: "codex",
      reason: "automatic-or-unknown-reviewer",
    });
  }

  // 3. Inode replacement with colliding 64-bit file ID and identical size/mtime invalidates cache.
  {
    const f = fixture(t);
    const canonicalFile = fs.realpathSync.native(f.file);
    assert.deepEqual(await f.routeAsync(), { owner: "clawd", reason: "current-human-reviewer" });
    const ids = collidingFileIds(t);
    const peer = path.join(f.home, "replacement.jsonl");
    fs.writeFileSync(
      peer,
      [
        line("session_meta", { id: SESSION }),
        line("turn_context", {
          turn_id: TURN,
          approvals_reviewer: "auto_review",
          approval_policy: "on-request",
        }),
      ].join("\n") + "\n"
    );
    const before = fs.statSync(canonicalFile, { bigint: true });
    const replacementIno = ids.snapshot(peer);
    ids.assertCollision(before.ino, replacementIno);
    const origStat = fs.promises.stat;
    t.mock.method(fs.promises, "stat", async (target, opts) => {
      const st = await origStat(target, opts);
      if (target === canonicalFile) {
        return {
          ...st,
          ino: typeof st.ino === "bigint" ? replacementIno : Number(replacementIno),
          isFile: () => st.isFile(),
        };
      }
      return st;
    });
    // Cache sees different identity -> opens file -> post-read stat sees different identity -> transcript-changed.
    assert.deepEqual(await f.routeAsync(), { owner: "codex", reason: "transcript-changed" });
  }

  // 4. Mid-read write invalidates and returns transcript-changed.
  {
    const f = fixture(t);
    const origOpen = fs.promises.open;
    let mutated = false;
    t.mock.method(fs.promises, "open", async (...args) => {
      const handle = await origOpen(...args);
      const origRead = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await origRead(...readArgs);
        if (!mutated) {
          mutated = true;
          fs.appendFileSync(f.file, `${line("response_item", { text: "mid-read" })}\n`);
        }
        return result;
      };
      return handle;
    });
    assert.deepEqual(await f.routeAsync(), { owner: "codex", reason: "transcript-changed" });
  }
});

test("resolveCodexApprovalRouteAsync handles split-chunk turn_context and enforces MAX_SCAN_BYTES", async (t) => {
  const ctxLine = line("turn_context", {
    turn_id: TURN,
    approvals_reviewer: "user",
    approval_policy: "on-request",
  });
  const f = fixture(t, "user", [
    responseRecord(CHUNK_BYTES - Math.floor((ctxLine.length + 1) / 2)),
  ]);
  assert.deepEqual(await f.routeAsync(), { owner: "clawd", reason: "current-human-reviewer" });

  // Bounded-out snapshot with smaller maxScanBytes still fails closed even after default-budget cache.
  assert.deepEqual(await f.routeAsync({ maxScanBytes: 2048 }), {
    owner: "codex",
    reason: "automatic-or-unknown-reviewer",
  });
});

test("resolveCodexApprovalRouteAsync evicts the oldest cache entry beyond 64 transcripts", async (t) => {
  clearCodexApprovalRouteCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-routing-lru-"));
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  t.after(() => {
    clearCodexApprovalRouteCache();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const makeFile = (idx) => {
    const file = path.join(sessions, `rollout-${idx}.jsonl`);
    fs.writeFileSync(
      file,
      [
        line("session_meta", { id: SESSION }),
        line("turn_context", {
          turn_id: TURN,
          approvals_reviewer: "user",
          approval_policy: "on-request",
        }),
      ].join("\n") + "\n"
    );
    return {
      session_id: `codex:${SESSION}`,
      turn_id: TURN,
      tool_name: "Bash",
      permission_mode: "default",
      transcript_path: file,
    };
  };

  const files = [];
  for (let i = 0; i < 65; i++) {
    const data = makeFile(i);
    files.push(data);
    assert.equal((await resolveCodexApprovalRouteAsync(data, { codexHome: home })).owner, "clawd");
  }

  // Entry 64 (newest) should still be cached (0 opens), while entry 0 (evicted) must reopen.
  const openMock = t.mock.method(fs.promises, "open");
  assert.equal(
    (await resolveCodexApprovalRouteAsync(files[64], { codexHome: home })).owner,
    "clawd"
  );
  assert.equal(openMock.mock.calls.length, 0, "most recent entry should remain cached");

  assert.equal(
    (await resolveCodexApprovalRouteAsync(files[0], { codexHome: home })).owner,
    "clawd"
  );
  assert.equal(openMock.mock.calls.length, 1, "oldest entry should have been evicted");
});

test("handleCodexPermission invokes transcript resolution at most once per request when external review is disabled", async () => {
  let interceptCalls = 0;
  const { routeCtx, pendingPermissions, shown } = makeCodexRouteCtx({
    deps: {
      shouldInterceptCodexPermissionAsync: async () => {
        interceptCalls += 1;
        return true;
      },
    },
  });

  await handleCodexPermission(routeCtx);
  assert.equal(interceptCalls, 1, "transcript check must run at most once without external review");
  assert.equal(pendingPermissions.length, 1);
  assert.equal(shown.length, 1);
});

test("handleCodexPermission re-checks interception when Codex permission mode changes before afterReview", async () => {
  let mode = "auto";
  let interceptCalls = 0;
  const { routeCtx, res, pendingPermissions } = makeCodexRouteCtx({
    ctx: {
      getCodexPermissionMode: () => mode,
    },
    deps: {
      shouldInterceptCodexPermissionAsync: async () => {
        interceptCalls += 1;
        if (interceptCalls === 1) {
          mode = "native";
          return true;
        }
        return false;
      },
    },
  });

  await handleCodexPermission(routeCtx);
  assert.equal(interceptCalls, 2, "mode change must invalidate per-request memo");
  assert.equal(pendingPermissions.length, 0);
  assert.equal(res.statusCode, 204);
});

test("runBlockingPermissionPipeline preserves single-tick synchronous execution for non-Codex routes", () => {
  const events = [];
  const res = makeFakeRes();
  const routeCtx = {
    ctx: {
      permLog() {},
      updateSession: () => events.push("updateSession"),
      showPermissionBubble: () => events.push("showPermissionBubble"),
      addPendingPermission: (entry) => {
        events.push("addPendingPermission");
        return entry;
      },
      removePendingPermission() {},
      pendingPermissions: [],
    },
    res,
    recordRequestHookEvent: { accepted: () => events.push("accepted") },
    deps: {
      addPendingPermission: (ctx, entry) => ctx.addPendingPermission(entry),
      removePendingPermission: (ctx, entry) => ctx.removePendingPermission(entry),
    },
  };

  // Do NOT await: synchronous routes must complete before the function returns its resolved promise.
  runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates: () => {
      events.push("pre");
      return true;
    },
    afterReview: () => {
      events.push("post");
      return true;
    },
    prepareEntry: () => ({
      permEntry: { res, interaction: null },
      sessionId: "local:claude:1",
      sessionUpdateOptions: {},
      shouldStartRemoteApproval: false,
    }),
  });

  assert.deepEqual(events, [
    "pre",
    "post",
    "addPendingPermission",
    "updateSession",
    "accepted",
    "showPermissionBubble",
  ]);
});
