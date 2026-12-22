"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  encodeClaudeProjectDir,
  getClaudeProjectsDir,
  probeTranscript,
  loadResumableSessionHistory,
  resolveResumeTarget,
  clearTitleExtractionCache,
  clearTranscriptIndexCache,
} = require("../src/session-history-loader");
const {
  LEGACY_HISTORY_VERSION,
  HISTORY_FILE_PREFIX,
  getHistoryFilePath,
  recordSessionHistoryFromStateBody,
} = require("../hooks/session-history");

describe("session history loader", () => {
  let root;
  let historyDir;
  let claudeProjectsDir;
  let projectCwd;
  const T0 = 1_700_000_000_000;
  const BOOT_A = T0 - 3_600_000;
  const BOOT_B = T0 + 600_000;

  beforeEach(() => {
    clearTitleExtractionCache();
    clearTranscriptIndexCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-history-loader-"));
    historyDir = path.join(root, "history");
    claudeProjectsDir = path.join(root, "claude-projects");
    projectCwd = path.join(root, "project");
    fs.mkdirSync(historyDir, { recursive: true });
    fs.mkdirSync(claudeProjectsDir, { recursive: true });
    fs.mkdirSync(projectCwd, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function record(sessionId, eventAt, boot = BOOT_A, overrides = {}, historyOptions = {}) {
    return recordSessionHistoryFromStateBody(
      {
        agent_id: "claude-code",
        session_id: sessionId,
        event: "UserPromptSubmit",
        state: "working",
        agent_pid: process.pid,
        source_pid: process.pid,
        cwd: projectCwd,
        session_title: `Session ${sessionId}`,
        ...overrides,
      },
      { historyDir, eventAt, uptime: () => (eventAt - boot) / 1000, env: {}, ...historyOptions }
    );
  }

  function writeTranscript(sessionId, cwd = projectCwd) {
    const dir = path.join(claudeProjectsDir, encodeClaudeProjectDir(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), '{"type":"user"}\n');
  }

  // A transcript whose lines the test controls, for title extraction cases.
  function writeTranscriptLines(sessionId, entries, cwd = projectCwd) {
    const dir = path.join(claudeProjectsDir, encodeClaudeProjectDir(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const body = entries
      .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
      .join("\n");
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), body ? `${body}\n` : "");
  }

  function loadOpts(extra = {}) {
    return {
      historyDir,
      claudeProjectsDir,
      now: BOOT_B + 60_000,
      uptime: () => 60,
      ...extra,
    };
  }

  describe("project directory encoding", () => {
    it("maps every character outside [A-Za-z0-9-] to a dash", () => {
      assert.equal(encodeClaudeProjectDir("/Users/me/Workspace/Work"), "-Users-me-Workspace-Work");
      // Two CJK characters collapse to two dashes, matching Claude Code.
      assert.equal(encodeClaudeProjectDir("/Users/me/Workspace/在场"), "-Users-me-Workspace---");
      assert.equal(encodeClaudeProjectDir("/a.b/c_d"), "-a-b-c-d");
      assert.equal(encodeClaudeProjectDir(""), null);
    });
  });

  describe("transcript probing", () => {
    it("honours the configured Claude home without probing the default account", () => {
      const previous = process.env.CLAUDE_CONFIG_DIR;
      try {
        process.env.CLAUDE_CONFIG_DIR = path.join(root, "custom-claude");
        assert.equal(
          getClaudeProjectsDir({ kind: "default", configDir: null }),
          path.join(os.homedir(), ".claude", "projects")
        );
        assert.equal(
          getClaudeProjectsDir({ kind: "default", configDir: null }, loadOpts()),
          claudeProjectsDir
        );
        assert.equal(
          getClaudeProjectsDir({ kind: "custom", configDir: path.join(root, "recorded-claude") }),
          path.join(root, "recorded-claude", "projects")
        );
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = previous;
      }
    });

    it("rejects path-bearing IDs before any transcript filesystem access", async (t) => {
      const syncReads = t.mock.method(fs, "lstatSync", () => {
        throw new Error("must not read");
      });
      const asyncReads = t.mock.method(fs.promises, "lstat", async () => {
        throw new Error("must not read");
      });
      for (const id of ["../secret", "x/y", "x\\y", "", "   ", "a\n"]) {
        assert.equal(
          await probeTranscript(
            "claude-code",
            id,
            projectCwd,
            { kind: "default", configDir: null },
            loadOpts()
          ),
          null
        );
      }
      assert.equal(syncReads.mock.callCount(), 0);
      assert.equal(asyncReads.mock.callCount(), 0);
    });

    it("treats access and I/O errors as unknown, not missing", async (t) => {
      writeTranscript("has-transcript");
      const lstat = fs.promises.lstat;
      t.mock.method(fs.promises, "lstat", async (file, ...args) => {
        if (String(file).endsWith("has-transcript.jsonl")) {
          throw Object.assign(new Error("unreadable"), { code: "EACCES" });
        }
        return lstat(file, ...args);
      });
      assert.equal(
        await probeTranscript(
          "claude-code",
          "has-transcript",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        null
      );
    });

    it("reports present, confidently missing, and unknown distinctly", async () => {
      writeTranscript("has-transcript");

      assert.equal(
        await probeTranscript(
          "claude-code",
          "has-transcript",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        true
      );
      // Project dir exists, this transcript does not -> a confident no.
      assert.equal(
        await probeTranscript(
          "claude-code",
          "no-transcript",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        false
      );
      // No project dir at all, and no sibling holds the id -> unknown.
      assert.equal(
        await probeTranscript(
          "claude-code",
          "anything",
          path.join(root, "elsewhere"),
          { kind: "default", configDir: null },
          loadOpts()
        ),
        null
      );
      // Another agent's layout is not ours to interpret.
      assert.equal(
        await probeTranscript(
          "codex",
          "x",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        null
      );
    });

    it("locates a transcript under a sibling project directory when the recorded cwd maps to none", async () => {
      writeTranscript("has-transcript", path.join(root, "worktree"));
      // `claude --resume <id>` looks the id up across project directories, so
      // a worktree record must read as present even though its recorded cwd
      // has no directory of its own.
      assert.equal(
        await probeTranscript(
          "claude-code",
          "has-transcript",
          path.join(root, "old-checkout"),
          { kind: "default", configDir: null },
          loadOpts()
        ),
        true
      );
      // Nothing anywhere holds this id — still "unknown", never "gone".
      assert.equal(
        await probeTranscript(
          "claude-code",
          "not-anywhere",
          path.join(root, "old-checkout"),
          { kind: "default", configDir: null },
          loadOpts()
        ),
        null
      );
    });

    it("looks across project directories when the recorded cwd's own directory exists but holds no transcript", async () => {
      // The #1072 worktree shape: the recorded cwd is a checkout that other
      // sessions used (its project directory exists), while this session's
      // transcript lives under the worktree's directory. The ENOENT branch
      // must still find it.
      writeTranscript("placeholder", projectCwd); // gives projectCwd its own directory
      writeTranscript("wt-session", path.join(root, "worktree"));
      assert.equal(
        await probeTranscript(
          "claude-code",
          "wt-session",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        true
      );
      // Project directory present, transcript absent from it, and the
      // completed cross-directory scan found the id nowhere — that is now a
      // confident no, not an unknown.
      assert.equal(
        await probeTranscript(
          "claude-code",
          "gone-session",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        false
      );
    });

    it("keeps an unreadable projects root or subdirectory at unknown, never missing", async (t) => {
      writeTranscript("placeholder", projectCwd); // the ENOENT branch needs the dir to exist
      // The projects root cannot be listed: the scan cannot even run.
      const readdir = fs.promises.readdir;
      t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
        if (path.resolve(String(dir)) === path.resolve(claudeProjectsDir)) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return readdir(dir, ...args);
      });
      assert.equal(
        await probeTranscript(
          "claude-code",
          "gone-session",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        null
      );
      // One subdirectory cannot be listed: the scan ran but is incomplete, so
      // a miss still cannot claim absence. The directory must exist first, or
      // it never enters the scan at all.
      const subdir = path.join(
        claudeProjectsDir,
        encodeClaudeProjectDir(path.join(root, "worktree"))
      );
      writeTranscript("unrelated", path.join(root, "worktree"));
      t.mock.restoreAll();
      t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
        if (path.resolve(String(dir)) === path.resolve(subdir)) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return readdir(dir, ...args);
      });
      assert.equal(
        await probeTranscript(
          "claude-code",
          "gone-session",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts()
        ),
        null
      );
    });

    it("shares one directory listing per directory, however many records miss", async (t) => {
      // Every miss used to re-walk every project directory's file names
      // (records × directories). With the shared file-name index a load
      // costs one readdir of the projects root plus one per subdirectory —
      // assert the structure, not milliseconds.
      writeTranscript("unrelated-a", path.join(root, "worktree"));
      writeTranscript("unrelated-b", path.join(root, "other-project"));
      for (let i = 0; i < 5; i++) {
        record(`daemon-${i}`, T0 - i, BOOT_A, { cwd: path.join(root, "ghost-checkout") });
      }
      const readdir = fs.promises.readdir;
      let projectReaddirs = 0;
      t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
        const resolved = path.resolve(String(dir));
        if (
          resolved === path.resolve(claudeProjectsDir) ||
          resolved.startsWith(`${path.resolve(claudeProjectsDir)}${path.sep}`)
        ) {
          projectReaddirs += 1;
        }
        return readdir(dir, ...args);
      });
      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows.length, 5);
      assert.ok(rows.every((row) => row.group === "other"));
      // projects root + worktree + other-project, once each for five misses.
      assert.equal(projectReaddirs, 3);
    });

    it("fails open to transcriptPresent: null when cross-project directory or entry budget is exceeded", async () => {
      writeTranscript("placeholder", projectCwd);
      for (let i = 0; i < 4; i++) {
        writeTranscript(`sibling-${i}`, path.join(root, `sibling-${i}`));
      }
      // 5 project directories exist, but budget allows only 2 -> scan is incomplete.
      assert.equal(
        await probeTranscript(
          "claude-code",
          "gone-session",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts({ maxTranscriptIndexDirs: 2, transcriptIndexTtlMs: 0 })
        ),
        null,
        "truncated directory scan must fail open to null, never false"
      );
      // With a sufficient directory budget, entry budget truncation also fails open.
      assert.equal(
        await probeTranscript(
          "claude-code",
          "gone-session",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts({
            maxTranscriptIndexDirs: 20,
            maxTranscriptIndexEntries: 2,
            transcriptIndexTtlMs: 0,
          })
        ),
        null,
        "truncated entry scan must fail open to null, never false"
      );
      // With sufficient budgets for all 5 dirs / 5 entries, miss returns false.
      assert.equal(
        await probeTranscript(
          "claude-code",
          "gone-session",
          projectCwd,
          { kind: "default", configDir: null },
          loadOpts({
            maxTranscriptIndexDirs: 20,
            maxTranscriptIndexEntries: 20,
            transcriptIndexTtlMs: 0,
          })
        ),
        false
      );
    });

    it("reuses the bounded transcript index within TTL and refreshes after expiry", async (t) => {
      writeTranscript("unrelated", path.join(root, "worktree"));
      record("ghost", T0, BOOT_A, { cwd: path.join(root, "ghost-checkout") });

      const readdir = fs.promises.readdir;
      let projectReaddirs = 0;
      t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
        const resolved = path.resolve(String(dir));
        if (
          resolved === path.resolve(claudeProjectsDir) ||
          resolved.startsWith(`${path.resolve(claudeProjectsDir)}${path.sep}`)
        ) {
          projectReaddirs += 1;
        }
        return readdir(dir, ...args);
      });

      let clockMs = 1_000_000;
      const opts = () => loadOpts({ transcriptIndexTtlMs: 5_000, cacheNow: () => clockMs });
      await loadResumableSessionHistory(opts());
      assert.equal(projectReaddirs, 2);

      // Within TTL: zero additional project readdirs.
      clockMs += 2_000;
      await loadResumableSessionHistory(opts());
      assert.equal(projectReaddirs, 2);

      // Past TTL: re-scans once.
      clockMs += 4_000;
      await loadResumableSessionHistory(opts());
      assert.equal(projectReaddirs, 4);
    });
  });

  describe("resume list", () => {
    it("probes each row against its recorded profile without exposing the profile path", async () => {
      const customConfigDir = path.join(root, "custom-claude");
      const defaultRecord = record("shared-id", T0, BOOT_A, {}, { env: {} });
      const customRecord = record(
        "shared-id",
        T0 + 1,
        BOOT_A,
        {},
        {
          env: { CLAUDE_CONFIG_DIR: customConfigDir },
        }
      );
      writeTranscript("shared-id");
      fs.mkdirSync(path.join(customConfigDir, "projects", encodeClaudeProjectDir(projectCwd)), {
        recursive: true,
      });

      const previous = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = path.join(root, "wrong-main-profile");
      try {
        const rows = await loadResumableSessionHistory(loadOpts());
        assert.equal(rows.length, 2);
        const defaultRow = rows.find((row) => row.historyKey === defaultRecord.record.historyKey);
        const customRow = rows.find((row) => row.historyKey === customRecord.record.historyKey);
        assert.equal(defaultRow.transcriptPresent, true);
        assert.equal(customRow.transcriptPresent, false);
        assert.equal(defaultRow.group, "confirmed");
        assert.equal(customRow.group, "other");
        assert.notEqual(defaultRow.historyKey, customRow.historyKey);
        assert.equal(Object.prototype.hasOwnProperty.call(defaultRow, "profile"), false);
        assert.equal(JSON.stringify(rows).includes(customConfigDir), false);
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = previous;
      }
    });

    it("keeps legacy rows visible but disables resume when profile provenance is absent", async () => {
      const legacy = {
        version: LEGACY_HISTORY_VERSION,
        agentId: "claude-code",
        sessionId: "legacy-session",
        cwd: projectCwd,
        title: "Legacy",
        lastState: "working",
        firstSeenAt: T0,
        lastEventAt: T0,
        endedAt: null,
        bootApproxAt: BOOT_A,
      };
      // Reproduce the v1 filename directly. Calling the current path helper
      // alone would let a migration bug change both production and fixture.
      const legacyHash = crypto
        .createHash("sha256")
        .update(`claude-code\0${legacy.sessionId}`)
        .digest("hex")
        .slice(0, 32);
      const legacyPath = path.join(historyDir, `${HISTORY_FILE_PREFIX}${legacyHash}.json`);
      assert.equal(
        getHistoryFilePath("claude-code", legacy.sessionId, {
          historyDir,
          version: LEGACY_HISTORY_VERSION,
        }),
        legacyPath
      );
      fs.writeFileSync(legacyPath, JSON.stringify(legacy));

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.sessionId, "legacy-session");
      assert.equal(row.resumeDisabledReason, "profile-unverified");
      assert.equal(row.transcriptPresent, null);
      assert.equal(row.group, "other");
      assert.match(row.historyKey, /^[a-f0-9]{32}$/);
      assert.equal(await resolveResumeTarget("claude-code", row.historyKey, loadOpts()), null);
    });

    it("puts resumable rows ahead and keeps a flagged missing transcript behind them", async () => {
      record("interrupted-one", T0);
      record("ended-one", T0 + 1000, BOOT_A, { event: "SessionEnd", state: "idle" });
      writeTranscript("ended-one");

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.deepEqual(
        rows.map((r) => r.sessionId),
        ["ended-one", "interrupted-one"]
      );
      assert.equal(rows[0].interrupted, false);
      assert.equal(rows[0].transcriptPresent, true);
      assert.equal(rows[0].group, "confirmed");
      assert.equal(rows[1].interrupted, true);
      assert.equal(rows[1].transcriptPresent, false, "no transcript was written for it");
      assert.equal(rows[1].group, "other");
      assert.equal(rows[1].cwd, projectCwd);
    });

    it("still offers a row whose transcript state is unknown", async () => {
      // No project directory at all, so the probe cannot tell.
      record("unknowable", T0);
      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows.length, 1);
      assert.equal(rows[0].transcriptPresent, null);
      assert.equal(rows[0].group, "other");
    });

    it("hides sessions that are already live on screen", async () => {
      record("running-now", T0);
      record("finished", T0 + 1000, BOOT_A, { event: "SessionEnd", state: "idle" });

      const rows = await loadResumableSessionHistory(
        loadOpts({
          activeRawSessionIds: new Set(["running-now"]),
        })
      );
      assert.deepEqual(
        rows.map((r) => r.sessionId),
        ["finished"]
      );
      assert.equal(rows[0].group, "other");
    });

    it("honours the row limit after the active filter", async () => {
      for (let i = 0; i < 5; i++) {
        record(`s-${i}`, T0 + i * 1000);
        writeTranscript(`s-${i}`);
      }
      const rows = await loadResumableSessionHistory(
        loadOpts({
          limit: 2,
          activeRawSessionIds: new Set(["s-4"]),
        })
      );
      assert.equal(rows.length, 2);
      assert.ok(!rows.some((r) => r.sessionId === "s-4"));
      assert.ok(
        rows.every((r) => r.group === "confirmed"),
        "the limit caps the visible list only"
      );
    });

    it("keeps a resumable row visible when unresumable records rank newer", async () => {
      // Thirty recency-ranked records without transcripts would fill the
      // whole visible list under a first-N read; grouping must keep the one
      // older resumable session on it instead.
      for (let i = 0; i < 30; i++) record(`ghost-${i}`, T0 - 1000 + i);
      record("real", T0 - 100_000);
      writeTranscript("real");

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows[0].sessionId, "real");
      assert.equal(rows[0].group, "confirmed");
      assert.equal(rows.filter((r) => r.group === "other").length, 30);
      assert.ok(rows.filter((r) => r.group === "confirmed").length <= 25);
    });

    it("finds a transcript under another project directory when the recorded cwd has none", async () => {
      // The cwd must exist for the row to lead the list (resolveResumeTarget
      // would refuse it otherwise), so build it before recording.
      fs.mkdirSync(path.join(root, "old-checkout"));
      record("moved", T0, BOOT_A, { cwd: path.join(root, "old-checkout") });
      writeTranscript("moved", path.join(root, "worktree"));

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sessionId, "moved");
      assert.equal(rows[0].transcriptPresent, true);
      assert.equal(rows[0].group, "confirmed");
      assert.equal(
        (await resolveResumeTarget("claude-code", rows[0].historyKey, loadOpts())).cwd,
        path.join(root, "old-checkout")
      );
    });

    it("folds a cross-directory hit whose recorded cwd has vanished", async () => {
      // Transcript found elsewhere, but the checkout is gone: a resume would
      // fail, so the row must not lead the list — still offered, still
      // clickable, folded away.
      record("moved", T0, BOOT_A, { cwd: path.join(root, "old-checkout") });
      writeTranscript("moved", path.join(root, "worktree"));

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows.length, 1);
      assert.equal(rows[0].transcriptPresent, true);
      assert.equal(rows[0].group, "other");
      assert.equal(rows[0].resumeDisabledReason, null);
      assert.equal(await resolveResumeTarget("claude-code", rows[0].historyKey, loadOpts()), null);
    });

    it("keeps an unknown verdict for a record no directory holds at all", async () => {
      // A daemon-born record whose cwd never mapped to a project directory:
      // the cross-directory scan runs and misses, so the row folds away as
      // "other" without the probe ever claiming the transcript is gone.
      record("daemon-born", T0, BOOT_A, { cwd: "/" });
      writeTranscript("unrelated", path.join(root, "some-project"));

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows.length, 1);
      assert.equal(rows[0].transcriptPresent, null);
      assert.equal(rows[0].group, "other");
    });

    it("names a confirmed row from a transcript found under another project directory", async () => {
      // The cwd still exists (so the row leads the list), but the transcript
      // only lives under the worktree's project directory. The title must come
      // from the file the probe actually located, not from the cwd's own path.
      fs.mkdirSync(path.join(root, "old-checkout"));
      record("moved", T0, BOOT_A, {
        cwd: path.join(root, "old-checkout"),
        session_title: "",
      });
      writeTranscriptLines(
        "moved",
        [{ type: "user", message: { role: "user", content: "Rework the moved worktree" } }],
        path.join(root, "worktree")
      );

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.transcriptPresent, true);
      assert.equal(row.group, "confirmed");
      assert.equal(row.title, "Rework the moved worktree");
    });

    it("names a folded row from a transcript found under another project directory", async () => {
      // The checkout is gone, so the row cannot lead the list — but its
      // transcript survives elsewhere and the folded row is still named.
      record("moved", T0, BOOT_A, {
        cwd: path.join(root, "old-checkout"),
        session_title: "",
      });
      writeTranscriptLines(
        "moved",
        [{ type: "user", message: { role: "user", content: "Recovered from the worktree" } }],
        path.join(root, "worktree")
      );

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.transcriptPresent, true);
      assert.equal(row.group, "other");
      assert.equal(row.title, "Recovered from the worktree");
    });

    it("does not read transcripts for confirmed rows beyond the limit", async (t) => {
      const limit = 3;
      for (let i = 0; i < limit + 2; i++) {
        record(`s-${i}`, T0 + i * 1000, BOOT_A, { session_title: "" });
        writeTranscriptLines(`s-${i}`, [
          { type: "user", message: { role: "user", content: `Prompt ${i}` } },
        ]);
      }
      const dir = path.join(claudeProjectsDir, encodeClaudeProjectDir(projectCwd));
      const transcriptPath = (id) => path.join(dir, `${id}.jsonl`);
      const opened = new Set();
      const realOpen = fs.promises.open;
      t.mock.method(fs.promises, "open", async (file, ...args) => {
        opened.add(String(file));
        return realOpen(file, ...args);
      });

      const rows = await loadResumableSessionHistory(loadOpts({ limit }));
      assert.equal(rows.filter((row) => row.group === "confirmed").length, limit);
      // The newest limit rows stay; the two older ones are cut, so their
      // transcripts must never be opened.
      for (let i = limit + 1; i >= 2; i--) {
        assert.ok(opened.has(transcriptPath(`s-${i}`)), `s-${i} should have been read`);
      }
      for (let i = 0; i < 2; i++) {
        assert.ok(!opened.has(transcriptPath(`s-${i}`)), `s-${i} must stay unread`);
      }
    });

    it("closes the transcript file when a read fails, without dropping other rows", async (t) => {
      record("bad-read", T0, BOOT_A, { session_title: "" });
      record("good-read", T0 + 1000, BOOT_A, { session_title: "" });
      const dir = path.join(claudeProjectsDir, encodeClaudeProjectDir(projectCwd));
      const badPath = path.join(dir, "bad-read.jsonl");
      writeTranscriptLines("bad-read", [
        { type: "user", message: { role: "user", content: "never surfaces" } },
      ]);
      writeTranscriptLines("good-read", [
        { type: "user", message: { role: "user", content: "still named" } },
      ]);
      const realOpen = fs.promises.open;
      let badClosed = false;
      t.mock.method(fs.promises, "open", async (file, ...args) => {
        if (String(file) === badPath) {
          return {
            read: async () => {
              throw Object.assign(new Error("io"), { code: "EIO" });
            },
            close: async () => {
              badClosed = true;
            },
          };
        }
        return realOpen(file, ...args);
      });

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(badClosed, true, "the failed read must still close its FileHandle");
      assert.equal(rows.find((row) => row.sessionId === "bad-read").title, null);
      assert.equal(rows.find((row) => row.sessionId === "good-read").title, "still named");
    });

    it("skips sidechain user records and names the session from the real prompt", async () => {
      record("sc", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("sc", [
        {
          type: "user",
          isSidechain: true,
          message: { role: "user", content: "subagent preamble" },
        },
        { type: "user", message: { role: "user", content: "the real prompt" } },
      ]);

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "the real prompt");
    });

    it("skips machine-wrapper content and names the session from the next real prompt", async () => {
      record("wrapped", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("wrapped", [
        {
          type: "user",
          message: { role: "user", content: "<local-command-stdout>noise</local-command-stdout>" },
        },
        { type: "user", message: { role: "user", content: "the actual ask" } },
      ]);

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "the actual ask");
    });

    it("does not read a transcript that is a symlink", {
      skip: process.platform === "win32",
    }, async () => {
      record("linked", T0, BOOT_A, { session_title: "" });
      const target = path.join(root, "real-transcript.jsonl");
      fs.writeFileSync(
        target,
        `${JSON.stringify({
          type: "user",
          message: { role: "user", content: "follow the link" },
        })}\n`
      );
      const dir = path.join(claudeProjectsDir, encodeClaudeProjectDir(projectCwd));
      fs.mkdirSync(dir, { recursive: true });
      fs.symlinkSync(target, path.join(dir, "linked.jsonl"));

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.transcriptPresent, false);
      assert.equal(row.title, null);
    });

    it("builds the cross-directory index once per load", async (t) => {
      // A missing id must not re-walk every directory's file names; the shared
      // index is built once and reused for every later miss.
      writeTranscript("unrelated-a", path.join(root, "worktree"));
      writeTranscript("unrelated-b", path.join(root, "other-project"));
      for (let i = 0; i < 5; i++) {
        record(`daemon-${i}`, T0 - i, BOOT_A, { cwd: path.join(root, "ghost-checkout") });
      }
      const realReaddir = fs.promises.readdir;
      let iterations = 0;
      const projectsRoot = `${path.resolve(claudeProjectsDir)}${path.sep}`;
      t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
        const result = await realReaddir(dir, ...args);
        if (!Array.isArray(result)) return result;
        const inProjects = path.resolve(String(dir)).startsWith(projectsRoot);
        if (!inProjects) return result;
        return new Proxy(result, {
          get(target, prop, receiver) {
            if (prop === Symbol.iterator) {
              return function* iterate() {
                for (const entry of target) {
                  iterations += 1;
                  yield entry;
                }
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      });

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows.length, 5);
      assert.ok(rows.every((row) => row.group === "other"));
      // The two project subdirectories' file-name lists, traversed once each.
      assert.equal(iterations, 2);
    });

    it("never returns prompts or responses", async () => {
      record("s", T0, BOOT_A, { assistant_last_output: "secret", prompt: "secret" });
      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.ok(!JSON.stringify(row).includes("secret"));
    });

    it("names a session from its first prompt when no title was recorded", async () => {
      record("titled", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("titled", [
        { type: "last-prompt", leafUuid: "leaf" },
        { type: "attachment", attachment: { path: "notes.txt" } },
        { type: "user", message: { role: "user", content: "Fix the theme loader crash" } },
        { type: "assistant", message: { role: "assistant", content: "On it" } },
      ]);

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "Fix the theme loader crash");
    });

    it("skips metadata rows and falls back to the slash command that started the session", async () => {
      record("cmd", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("cmd", [
        { type: "user", isMeta: true, message: { role: "user", content: "meta noise" } },
        {
          type: "user",
          message: { role: "user", content: "<command-message>specrune-init</command-message>" },
        },
        {
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", content: "x" }] },
        },
      ]);

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "/specrune-init");
    });

    it("keeps reading when the transcript head is one huge record", async () => {
      record("big", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("big", [
        JSON.stringify({ type: "attachment", data: "x".repeat(20 * 1024) }),
        { type: "user", message: { role: "user", content: "After the big line" } },
      ]);

      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "After the big line");
    });

    it("never overrides a recorded title, nor names rows it cannot confirm", async () => {
      record("named", T0, BOOT_A, { session_title: "Recorded title" });
      writeTranscriptLines("named", [
        { type: "user", message: { role: "user", content: "From transcript" } },
      ]);
      // An empty transcript file probes as false — nothing to name.
      record("gone", T0 + 1000, BOOT_A, { session_title: "" });
      writeTranscriptLines("gone", []);

      const rows = await loadResumableSessionHistory(loadOpts());
      const named = rows.find((row) => row.sessionId === "named");
      const gone = rows.find((row) => row.sessionId === "gone");
      assert.equal(named.title, "Recorded title");
      assert.equal(gone.title, null);
    });

    it("gives no title when the opening prompt is secret-shaped, even if a later prompt is plain", async () => {
      record("secret", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("secret", [
        {
          type: "user",
          message: {
            role: "user",
            content: "deploy with token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
          },
        },
        { type: "user", message: { role: "user", content: "a perfectly normal follow-up" } },
      ]);
      // The opening line decides; a secret in it means "no safe name", so the
      // extraction must not fall through to the next prompt.
      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, null);
    });

    it("titles a multi-line prompt from its first line even when a later line holds a key", async () => {
      record("multi", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("multi", [
        {
          type: "user",
          message: { role: "user", content: "please deploy this\nAWS key AKIAABCDEFGHIJKLMNOP" },
        },
      ]);
      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "please deploy this");
    });

    it("survives null entries and null content parts without dropping any row", async () => {
      record("null-part", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("null-part", [
        "null",
        {
          type: "user",
          message: { role: "user", content: [null, { type: "text", text: "kept the list alive" }] },
        },
      ]);
      record("healthy", T0 + 1000, BOOT_A, { session_title: "" });
      writeTranscriptLines("healthy", [
        { type: "user", message: { role: "user", content: "second row intact" } },
      ]);

      const rows = await loadResumableSessionHistory(loadOpts());
      assert.equal(rows.length, 2);
      assert.equal(rows.find((row) => row.sessionId === "null-part").title, "kept the list alive");
      assert.equal(rows.find((row) => row.sessionId === "healthy").title, "second row intact");
    });

    it("names a prompt that merely mentions tool_result", async () => {
      record("asks", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("asks", [
        {
          type: "user",
          message: { role: "user", content: "why does tool_result come back empty?" },
        },
      ]);
      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "why does tool_result come back empty?");
    });

    it("keeps the slash command found before a record that overruns the 1MiB cap", async () => {
      record("big-cmd", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("big-cmd", [
        {
          type: "user",
          message: { role: "user", content: "<command-message>specrune-init</command-message>" },
        },
        JSON.stringify({ type: "attachment", data: "x".repeat(1100 * 1024) }),
      ]);
      const [row] = await loadResumableSessionHistory(loadOpts());
      assert.equal(row.title, "/specrune-init");
    });

    it("extracts once per unchanged transcript without extra stat calls and again after it changes", async (t) => {
      record("cached", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("cached", [
        { type: "user", message: { role: "user", content: "Original opening line" } },
      ]);
      record("unnamed", T0 + 1000, BOOT_A, { session_title: "" });
      writeTranscriptLines("unnamed", [
        {
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", content: "x" }] },
        },
      ]);
      const transcriptPath = (id) =>
        path.join(claudeProjectsDir, encodeClaudeProjectDir(projectCwd), `${id}.jsonl`);
      const first = await loadResumableSessionHistory(loadOpts());
      assert.equal(first.find((row) => row.sessionId === "cached").title, "Original opening line");
      assert.equal(first.find((row) => row.sessionId === "unnamed").title, null);

      // A second load over the same unchanged files — titled or not — must
      // not open a single transcript again or call fs.promises.stat.
      const realOpen = fs.promises.open;
      let opens = 0;
      t.mock.method(fs.promises, "open", async (file, ...args) => {
        if (
          String(file) === transcriptPath("cached") ||
          String(file) === transcriptPath("unnamed")
        ) {
          opens += 1;
        }
        return realOpen(file, ...args);
      });
      const statSpy = t.mock.method(fs.promises, "stat", async () => {
        throw new Error(
          "extractTitleFromTranscript must reuse lstat metadata from locateTranscript"
        );
      });
      const second = await loadResumableSessionHistory(loadOpts());
      assert.equal(second.find((row) => row.sessionId === "cached").title, "Original opening line");
      assert.equal(second.find((row) => row.sessionId === "unnamed").title, null);
      assert.equal(opens, 0);
      assert.equal(statSpy.mock.callCount(), 0);

      // The file changed (content and mtime both) — extract again.
      const later = new Date(Date.now() + 10_000);
      fs.utimesSync(transcriptPath("cached"), later, later);
      writeTranscriptLines("cached", [
        { type: "user", message: { role: "user", content: "A different opening line" } },
      ]);
      fs.utimesSync(transcriptPath("cached"), later, later);
      const third = await loadResumableSessionHistory(loadOpts());
      assert.equal(
        third.find((row) => row.sessionId === "cached").title,
        "A different opening line"
      );
      assert.ok(opens > 0);
      assert.equal(statSpy.mock.callCount(), 0);
    });

    it("executes zero synchronous fs.*Sync calls during loadResumableSessionHistory and resolveResumeTarget", async (t) => {
      const recorded = record("nonblocking", T0, BOOT_A, { session_title: "" });
      writeTranscriptLines("nonblocking", [
        { type: "user", message: { role: "user", content: "Non-blocking prompt" } },
      ]);
      record("missing-cwd", T0 - 1000, BOOT_A, { cwd: path.join(root, "gone-dir") });

      const syncCalls = [];
      for (const key of Object.keys(fs)) {
        if (key.endsWith("Sync") && typeof fs[key] === "function") {
          t.mock.method(fs, key, () => {
            syncCalls.push(key);
            throw new Error(`unexpected synchronous fs.${key}`);
          });
        }
      }

      try {
        const rows = await loadResumableSessionHistory(loadOpts());
        const target = await resolveResumeTarget(
          "claude-code",
          recorded.record.historyKey,
          loadOpts()
        );
        assert.deepEqual(syncCalls, []);
        assert.equal(rows.length, 2);
        assert.equal(rows[0].title, "Non-blocking prompt");
        assert.equal(target.cwd, projectCwd);
      } finally {
        t.mock.restoreAll();
      }
    });
  });

  describe("resume target resolution", () => {
    it("reads the working directory from the store, not from the caller", async () => {
      const recorded = record("target", T0);
      const resolved = await resolveResumeTarget(
        "claude-code",
        recorded.record.historyKey,
        loadOpts()
      );
      assert.deepEqual(resolved, {
        agentId: "claude-code",
        sessionId: "target",
        historyKey: recorded.record.historyKey,
        cwd: projectCwd,
        profile: { kind: "default", configDir: null },
      });
    });

    it("refuses unknown rows and vanished folders", async () => {
      const recorded = record("target", T0);
      assert.equal(await resolveResumeTarget("claude-code", "0".repeat(32), loadOpts()), null);
      assert.equal(
        await resolveResumeTarget("codex", recorded.record.historyKey, loadOpts()),
        null
      );
      assert.equal(await resolveResumeTarget(null, recorded.record.historyKey, loadOpts()), null);

      fs.rmSync(projectCwd, { recursive: true, force: true });
      assert.equal(
        await resolveResumeTarget("claude-code", recorded.record.historyKey, loadOpts()),
        null,
        "a deleted project folder must not be relaunched into"
      );
    });
  });
});
