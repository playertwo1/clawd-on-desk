"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  workBuddyDataDirs,
  readWorkBuddyDatabaseSession,
  readWorkBuddyDatabaseTitle,
  createWorkBuddySessionTitleTracker,
} = require("../src/workbuddy-session-title");
const { createJsonlSessionTitleTracker } = require("../src/jsonl-session-title");
const createAgentRuntimeMain = require("../src/agent-runtime-main");
const initState = require("../src/state");
const themeLoader = require("../src/theme-loader");

let DatabaseSync;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {}
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-workbuddy-title-"));
  try {
    await run(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function makeRuntimeState() {
  themeLoader.init(path.join(__dirname, "..", "src"));
  const sounds = [];
  const state = initState({
    theme: themeLoader.loadTheme("clawd"),
    lang: "en",
    pendingPermissions: [],
    playSound: (name) => sounds.push(name),
    sendToRenderer() {},
    syncHitWin() {},
    sendToHitWin() {},
    buildContextMenu() {},
    buildTrayMenu() {},
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    mouseStillSince: Date.now(),
    getSessionAliases: () => ({}),
  });
  return { state, sounds };
}

function createDatabase(dir, rows) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "workbuddy.db"));
  db.exec(
    "DROP TABLE IF EXISTS sessions; " +
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, custom_title TEXT, cwd TEXT, deleted_at INTEGER, status TEXT)"
  );
  const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)");
  for (const row of rows) insert.run(row[0], row[1], row[2], row[3], row[4], row[5] ?? null);
  db.close();
}

function createLegacyDatabase(dir, rows) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "workbuddy.db"));
  db.exec(
    "DROP TABLE IF EXISTS sessions; " +
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, custom_title TEXT, cwd TEXT, deleted_at INTEGER)"
  );
  const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)");
  for (const row of rows) insert.run(...row);
  db.close();
}

function updateDatabase(dir, sql, ...args) {
  const db = new DatabaseSync(path.join(dir, "workbuddy.db"));
  db.prepare(sql).run(...args);
  db.close();
}

// Wraps fs/promises so the reader parks on the read after `pauseAfterReads`.
// This is a real read barrier: the bytes before it are already consumed, and
// the scan is genuinely still in flight until resume() is called. `parked`
// resolves the moment the reader is held, so tests can await it instead of
// polling the clock.
function makePausedReaderFs(pauseAfterReads = 1) {
  const fsp = require("node:fs/promises");
  let reads = 0;
  let armed = true;
  let release;
  let markParked;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const parked = new Promise((resolve) => {
    markParked = resolve;
  });
  return {
    fs: {
      async open(...args) {
        const fd = await fsp.open(...args);
        return {
          stat: (...a) => fd.stat(...a),
          close: (...a) => fd.close(...a),
          async read(buffer, offset, length, position) {
            reads++;
            if (armed && reads > pauseAfterReads) {
              armed = false;
              markParked();
              await gate;
            }
            return fd.read(buffer, offset, length, position);
          },
        };
      },
    },
    parked,
    resume: () => release(),
  };
}

function runtimeWorkBuddyOptions(extra = {}) {
  return {
    agentId: "workbuddy",
    profileId: "local",
    rawSessionId: "s1",
    cwd: "/project",
    ...extra,
  };
}

function hash(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

describe("WorkBuddy native title storage", () => {
  it("uses an absolute configured home and both desktop generations", () => {
    const home = path.resolve("fixture-home");
    const custom = path.resolve("custom-workbuddy");
    assert.deepEqual(
      workBuddyDataDirs({ homeDir: home, env: { WORKBUDDY_CONFIG_DIR: ` ${custom} ` } }),
      [custom, path.join(home, ".workbuddy-ai"), path.join(home, ".workbuddy")]
    );
    assert.equal(
      workBuddyDataDirs({ homeDir: home, env: { WORKBUDDY_CONFIG_DIR: "relative" } }).length,
      2
    );
  });

  it("reads only the matching session, prefers custom names, and leaves bytes unchanged", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [
        ["s1", "Generated name", "User renamed chat", "/project", null],
        ["other", "Wrong session", null, "/project", null],
      ]);
      const file = path.join(dir, "workbuddy.db");
      const before = hash(file);
      assert.equal(
        readWorkBuddyDatabaseTitle({ rawSessionId: "s1", cwd: "/project" }, { dataDirs: [dir] }),
        "User renamed chat"
      );
      assert.equal(
        readWorkBuddyDatabaseTitle({ rawSessionId: "s1", cwd: "/different" }, { dataDirs: [dir] }),
        null
      );
      assert.equal(
        readWorkBuddyDatabaseTitle({ rawSessionId: "s1' OR 1=1 --" }, { dataDirs: [dir] }),
        null
      );
      assert.equal(hash(file), before);
      // The read-only handle is closed, so the application can still write.
      const db = new DatabaseSync(file);
      db.prepare("UPDATE sessions SET custom_title = ? WHERE id = ?").run("Renamed again", "s1");
      db.close();
      assert.equal(
        readWorkBuddyDatabaseTitle({ rawSessionId: "s1" }, { dataDirs: [dir] }),
        "Renamed again"
      );
    });
  });

  it("prefers the home owning the transcript and ignores deleted/oversized rows", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const current = path.join(home, ".workbuddy-ai");
      const legacy = path.join(home, ".workbuddy");
      createDatabase(current, [["s1", "Stale current home", null, "/project", null]]);
      createDatabase(legacy, [
        ["s1", "Active legacy home", null, "/project", null],
        ["deleted", "Deleted", null, "/project", 1],
        ["large", "x".repeat(5000), null, "/project", null],
        ["custom-only", null, "Custom only", "/project", null],
      ]);
      const options = { homeDir: home, env: {} };
      assert.equal(
        readWorkBuddyDatabaseTitle(
          { rawSessionId: "s1", transcriptPath: path.join(legacy, "projects", "p", "s1.jsonl") },
          options
        ),
        "Active legacy home"
      );
      for (const rawSessionId of ["deleted", "large", "missing"]) {
        assert.equal(readWorkBuddyDatabaseTitle({ rawSessionId }, options), null);
      }
      assert.equal(
        readWorkBuddyDatabaseTitle({ rawSessionId: "custom-only" }, options),
        "Custom only"
      );
    });
  });

  it("tolerates absent files, unavailable SQLite, and unknown/corrupt schemas", async () => {
    await fixture(async (dir) => {
      const options = {
        dataDirs: [dir],
        openDatabase: () => {
          throw new Error("unsupported SQLite");
        },
      };
      assert.equal(readWorkBuddyDatabaseTitle({ rawSessionId: "s1" }, options), null);
      assert.deepEqual(fs.readdirSync(dir), []);
      fs.writeFileSync(path.join(dir, "workbuddy.db"), "not a database");
      assert.equal(readWorkBuddyDatabaseTitle({ rawSessionId: "s1" }, options), null);
      assert.equal(readWorkBuddyDatabaseTitle({ rawSessionId: "s1" }, { dataDirs: [dir] }), null);
    });
  });

  it("issue #655: reports an unreadable database as unknown, never as archive evidence", async () => {
    await fixture(async (dir) => {
      const options = {
        dataDirs: [dir],
        openDatabase: () => {
          throw new Error("unsupported SQLite");
        },
      };
      assert.equal(readWorkBuddyDatabaseSession({ rawSessionId: "s1" }, options), null);
      assert.deepEqual(fs.readdirSync(dir), []);
      fs.writeFileSync(path.join(dir, "workbuddy.db"), "not a database");
      assert.equal(readWorkBuddyDatabaseSession({ rawSessionId: "s1" }, options), null);
      assert.equal(readWorkBuddyDatabaseSession({ rawSessionId: "s1" }, { dataDirs: [dir] }), null);
    });
  });

  it("issue #655: reports archived and deleted rows, and reports nothing for unknown ones", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [
        ["active", "Active chat", null, "/project", null, "Pending"],
        ["archived", "Archived chat", null, "/project", null, "archived"],
        ["deleted", "Deleted chat", null, "/project", 1700, "Pending"],
        ["completed", "Completed chat", null, "/project", null, "completed"],
      ]);
      // The lifecycle is only reported for the home owning the transcript.
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      const read = (rawSessionId) =>
        readWorkBuddyDatabaseSession(
          { rawSessionId, cwd: "/project", transcriptPath },
          { dataDirs: [dir] }
        );
      assert.deepEqual(read("active"), { title: "Active chat", archived: false, home: dir });
      assert.deepEqual(read("archived"), { title: "Archived chat", archived: true, home: dir });
      assert.deepEqual(read("deleted"), { title: null, archived: true, home: dir });
      assert.deepEqual(read("completed"), { title: "Completed chat", archived: false, home: dir });
      assert.equal(read("missing"), null);
    });
  });

  it("issue #655: without an owning transcript the lifecycle is always unknown", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Some title", null, "/project", null, "archived"]]);
      // No transcript at all.
      assert.equal(
        readWorkBuddyDatabaseSession({ rawSessionId: "s1", cwd: "/project" }, { dataDirs: [dir] })
          .archived,
        null
      );
      // A transcript that no known home owns.
      const outside = path.join(path.dirname(dir), "elsewhere", "s1.jsonl");
      const result = readWorkBuddyDatabaseSession(
        { rawSessionId: "s1", cwd: "/project", transcriptPath: outside },
        { dataDirs: [dir] }
      );
      assert.equal(result.archived, null, "an unowned transcript cannot pick a lifecycle home");
      assert.equal(result.title, "Some title", "the title is still searched across homes");
    });
  });

  it("issue #655: decides lifecycle only from the home owning the transcript", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const owner = path.join(home, ".workbuddy-ai");
      const sibling = path.join(home, ".workbuddy");
      // The owning home has the live row but no title; the sibling holds an
      // archived copy of the same id and cwd.
      createDatabase(owner, [["s1", null, null, "/project", null, "Pending"]]);
      createDatabase(sibling, [["s1", "Archived copy", null, "/project", null, "archived"]]);
      const options = { homeDir: home, env: {} };
      const transcriptPath = path.join(owner, "projects", "p", "s1.jsonl");
      const live = readWorkBuddyDatabaseSession(
        { rawSessionId: "s1", cwd: "/project", transcriptPath },
        options
      );
      assert.deepEqual(live, { title: "Archived copy", archived: false, home: owner });
      // Pinning the owning home keeps the same verdict when a late read has no
      // transcript path to sort with.
      assert.deepEqual(
        readWorkBuddyDatabaseSession(
          { rawSessionId: "s1", cwd: "/project", lifecycleHome: owner },
          options
        ),
        { title: "Archived copy", archived: false, home: owner }
      );
    });
  });

  it("issue #655: a missing or unreadable owning home never adopts a sibling's archive copy", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const owner = path.join(home, ".workbuddy-ai");
      const sibling = path.join(home, ".workbuddy");
      createDatabase(owner, [["elsewhere", "Other", null, "/project", null, "Pending"]]);
      createDatabase(sibling, [["s1", "Sibling copy", null, "/project", null, "archived"]]);
      const options = { homeDir: home, env: {} };
      const transcriptPath = path.join(owner, "projects", "p", "s1.jsonl");
      const missing = readWorkBuddyDatabaseSession(
        { rawSessionId: "s1", cwd: "/project", transcriptPath },
        options
      );
      assert.equal(missing.archived, null, "the owning home has no row, so lifecycle is unknown");
      const unreadable = readWorkBuddyDatabaseSession(
        { rawSessionId: "s1", cwd: "/project", transcriptPath },
        {
          ...options,
          openDatabase: (file) => {
            if (file.startsWith(owner)) throw new Error("locked");
            const { DatabaseSync: Db } = require("node:sqlite");
            return new Db(file, { readOnly: true });
          },
        }
      );
      assert.equal(
        unreadable.archived,
        null,
        "the owning home cannot be read, so lifecycle is unknown"
      );
    });
  });

  it("issue #655: a table without a status column still supplies titles and reports unknown lifecycle", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createLegacyDatabase(dir, [["s1", "Legacy title", null, "/project", null]]);
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      assert.deepEqual(
        readWorkBuddyDatabaseSession(
          { rawSessionId: "s1", cwd: "/project", transcriptPath },
          { dataDirs: [dir] }
        ),
        { title: "Legacy title", archived: null, home: dir }
      );
      const updates = [];
      const retired = [];
      const session = {};
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        getSession: () => session,
        updateTitle: (id, title) => updates.push(title),
        onRetired: (i) => retired.push(i),
        pollMs: 60_000,
      });
      try {
        tracker.track({ sessionId: "s1", rawSessionId: "s1", cwd: "/project", transcriptPath });
        await tracker.poll();
        assert.deepEqual(updates, ["Legacy title"]);
        assert.deepEqual(retired, []);
      } finally {
        tracker.clear();
      }
    });
  });

  it("issue #655: observes an archive committed by another open WAL-mode connection", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      const file = path.join(dir, "workbuddy.db");
      const writer = new DatabaseSync(file);
      try {
        assert.equal(writer.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
        writer.exec(
          "CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, custom_title TEXT, cwd TEXT, deleted_at INTEGER, status TEXT)"
        );
        writer
          .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)")
          .run("s1", "Name", null, "/project", null, "Pending");
        writer.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run("s1");
        // A separate connection must see the committed value the observer
        // relies on for archive detection.
        assert.deepEqual(
          readWorkBuddyDatabaseSession(
            {
              rawSessionId: "s1",
              cwd: "/project",
              transcriptPath: path.join(dir, "projects", "p", "s1.jsonl"),
            },
            { dataDirs: [dir] }
          ),
          { title: "Name", archived: true, home: dir }
        );
      } finally {
        writer.close();
      }
    });
  });
});

describe("WorkBuddy title observer", () => {
  it("discovers delayed ai-title and custom-title without another hook", async () => {
    await fixture(async (dir) => {
      const transcriptPath = path.join(dir, "s1.jsonl");
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "message", content: "Prompt content must not be a native title" })}\n`
      );
      const session = {};
      const updates = [];
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        getSession: () => session,
        updateTitle: (id, title) => updates.push([id, title]),
        pollMs: 60_000,
      });
      try {
        tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
        await tracker.poll();
        assert.deepEqual(updates, []);
        fs.appendFileSync(
          transcriptPath,
          `${JSON.stringify({ type: "ai-title", sessionId: "other", aiTitle: "Wrong chat" })}\n` +
            `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Generated chat name" })}\n`
        );
        await tracker.poll();
        assert.deepEqual(updates.at(-1), ["s1", "Generated chat name"]);
        fs.appendFileSync(
          transcriptPath,
          `${JSON.stringify({ type: "custom-title", sessionId: "s1", customTitle: "Renamed chat" })}\n` +
            `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Later generation" })}\n`
        );
        await tracker.poll();
        assert.deepEqual(updates.at(-1), ["s1", "Renamed chat"]);
      } finally {
        tracker.clear();
      }
    });
  });

  it("bounds each JSONL scan while eventually reaching a late title", async () => {
    await fixture(async (dir) => {
      const transcriptPath = path.join(dir, "s1.jsonl");
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "message", content: "x".repeat(150_000) })}\n` +
          `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Late native name" })}\n`
      );
      const scans = [];
      const reader = createJsonlSessionTitleTracker({
        maxScanBytes: 64 * 1024,
        onScan: (scan) => scans.push(scan),
      });
      try {
        const input = { event: "Stop", sessionId: "s1", transcriptPath };
        assert.equal(await reader.resolve(input), null);
        assert.equal(await reader.resolve(input), null);
        assert.equal(await reader.resolve(input), "Late native name");
        assert.ok(scans.every((scan) => scan.contentBytesRead <= 64 * 1024));
      } finally {
        reader.clear();
      }
    });
  });

  it("serializes overlapping polls and discards reads after end, resume, or disable", async () => {
    for (const action of ["end", "resume", "disable"]) {
      const resolvers = [];
      let reads = 0;
      let session = {};
      const updates = [];
      const tracker = createWorkBuddySessionTitleTracker({
        getSession: () => session,
        updateTitle: (...args) => updates.push(args),
        pollMs: 60_000,
        readTitle: () => {
          reads++;
          return new Promise((done) => {
            resolvers.push(done);
          });
        },
      });
      try {
        tracker.track({ sessionId: "s1", rawSessionId: "s1" });
        const pending = tracker.poll();
        assert.equal(reads, 1);
        if (action === "disable") session = null;
        else {
          tracker.clear("s1");
          if (action === "resume") {
            session = {};
            tracker.track({ sessionId: "s1", rawSessionId: "s1" });
          }
        }
        resolvers[0]("Old name");
        await pending;
        assert.deepEqual(updates, []);
        if (action === "resume") {
          resolvers[1]("Resumed name");
          await tracker.poll();
          assert.deepEqual(updates, [["s1", "Resumed name"]]);
        }
        if (action === "disable") {
          await tracker.poll();
          assert.equal(tracker.size(), 0);
        }
      } finally {
        tracker.clear();
      }
    }
  });

  it("issue #655: retires once the row is archived or deleted and never on unknown evidence", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      for (const [label, mutate, extraRows] of [
        [
          "status-archived",
          "UPDATE sessions SET status = 'archived' WHERE id = 's1'",
          [["s1", "Name", null, "/project", null, "Pending"]],
        ],
        [
          "deleted_at",
          "UPDATE sessions SET deleted_at = 1700 WHERE id = 's1'",
          [["s1", "Name", null, "/project", null, "Pending"]],
        ],
        ["missing-row", null, []],
      ]) {
        createDatabase(dir, extraRows);
        const session = {};
        const retired = [];
        const tracker = createWorkBuddySessionTitleTracker({
          dataDirs: [dir],
          getSession: () => session,
          onRetired: (info) => retired.push(info),
          pollMs: 60_000,
        });
        try {
          tracker.track({ sessionId: "s1", rawSessionId: "s1", cwd: "/project", transcriptPath });
          await tracker.poll();
          if (mutate) {
            updateDatabase(dir, mutate);
            await tracker.poll();
            assert.deepEqual(
              retired,
              [{ sessionId: "s1", rawSessionId: "s1", lifecycleHome: dir }],
              label
            );
            assert.equal(tracker.size(), 0, label);
          } else {
            assert.deepEqual(retired, [], label);
          }
        } finally {
          tracker.clear();
        }
      }
    });
  });

  it("issue #655: an unavailable database reader is consulted and never retires", async () => {
    await fixture(async (dir) => {
      const session = {};
      const retired = [];
      let openerCalls = 0;
      // The file has to exist or the injected opener is never consulted.
      fs.writeFileSync(path.join(dir, "workbuddy.db"), "");
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        getSession: () => session,
        openDatabase: () => {
          openerCalls++;
          throw new Error("unsupported SQLite");
        },
        onRetired: (i) => retired.push(i),
        pollMs: 60_000,
      });
      try {
        tracker.track({ sessionId: "s1", rawSessionId: "s1" });
        await tracker.poll();
        assert.ok(openerCalls >= 1, "the injected opener must be exercised");
        assert.deepEqual(retired, []);
      } finally {
        tracker.clear();
      }
    });
  });

  it("issue #655: a real archive retires the observed session", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Name", null, "/project", null, "archived"]]);
      const session = {};
      const retired = [];
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        getSession: () => session,
        onRetired: (i) => retired.push(i),
        pollMs: 60_000,
      });
      try {
        tracker.track({
          sessionId: "s1",
          rawSessionId: "s1",
          cwd: "/project",
          transcriptPath: path.join(dir, "projects", "p", "s1.jsonl"),
        });
        await tracker.poll();
        assert.equal(retired.length, 1, "a real archive retires the observed session");
      } finally {
        tracker.clear();
      }
    });
  });

  it("issue #655: never retires a live card from a sibling home's archive copy", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const owner = path.join(home, ".workbuddy-ai");
      const sibling = path.join(home, ".workbuddy");
      createDatabase(owner, [["s1", null, null, "/project", null, "Pending"]]);
      createDatabase(sibling, [["s1", "Archived copy", null, "/project", null, "archived"]]);
      const session = {};
      const retired = [];
      const tracker = createWorkBuddySessionTitleTracker({
        homeDir: home,
        env: {},
        getSession: () => session,
        onRetired: (i) => retired.push(i),
        pollMs: 60_000,
      });
      try {
        tracker.track({
          sessionId: "s1",
          rawSessionId: "s1",
          cwd: "/project",
          transcriptPath: path.join(owner, "projects", "p", "s1.jsonl"),
        });
        await tracker.poll();
        assert.deepEqual(retired, []);
      } finally {
        tracker.clear();
      }
    });
  });

  it("issue #655: a transcript outside every home never retires a card", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Copy", null, "/project", null, "archived"]]);
      const retired = [];
      const session = {};
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        getSession: () => session,
        onRetired: (i) => retired.push(i),
        pollMs: 60_000,
      });
      try {
        const outside = path.join(path.dirname(dir), "elsewhere", "s1.jsonl");
        tracker.track({
          sessionId: "s1",
          rawSessionId: "s1",
          cwd: "/project",
          transcriptPath: outside,
        });
        await tracker.poll();
        assert.deepEqual(retired, [], "an unowned transcript cannot pick the archive home");
        tracker.clear("s1");
        tracker.track({ sessionId: "s1", rawSessionId: "s1", cwd: "/project" });
        await tracker.poll();
        assert.deepEqual(retired, [], "no transcript is unknown, not an archive");
      } finally {
        tracker.clear();
      }
    });
  });

  // These two tests replace the transcript while the old scan still holds it
  // open, so that the next event has to notice the changed file identity.
  // Windows refuses to rename over a file another handle holds open
  // (fs.renameSync raises EPERM), so the precondition cannot be built there;
  // the identity comparison itself is platform-independent and is exercised on
  // macOS and Linux.
  const replaceWhileOpen = {
    timeout: 10_000,
    skip:
      process.platform === "win32"
        ? "Windows cannot replace a file that another handle holds open"
        : false,
  };

  it(
    "issue #655: a replacement before the SessionStart sample drops the old reader immediately",
    replaceWhileOpen,
    async () => {
      await fixture(async (dir) => {
        const transcriptPath = path.join(dir, "s.jsonl");
        const filler = `{"type":"message","content":"${"x".repeat(500)}"}\n`;
        fs.writeFileSync(
          transcriptPath,
          `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Old file title" })}\n` +
            filler.repeat(400)
        ); // > one 64 KiB chunk, < one 1 MiB scan
        const barrier = makePausedReaderFs(1);
        const updates = [];
        const session = {};
        const tracker = createWorkBuddySessionTitleTracker({
          dataDirs: [path.join(dir, "absent")],
          getSession: () => session,
          updateTitle: (id, title) => updates.push(title),
          readerFs: barrier.fs,
          pollMs: 60_000,
        });
        try {
          tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
          // The title chunk is consumed and the old scan is parked; replace the
          // file before beginTurn takes its identity sample.
          await barrier.parked;
          const replacement = path.join(dir, "replacement.jsonl");
          fs.writeFileSync(
            replacement,
            `${JSON.stringify({ type: "message", content: "no title here" })}\n`
          );
          fs.renameSync(replacement, transcriptPath);
          tracker.beginTurn({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
          barrier.resume();
          await tracker.poll();
          assert.deepEqual(updates, [], "the old reader must be dropped before the new turn reads");
        } finally {
          barrier.resume();
          tracker.clear();
        }
      });
    }
  );

  it(
    "issue #655: a replacement after the SessionStart sample surfaces on the next event",
    replaceWhileOpen,
    async () => {
      await fixture(async (dir) => {
        const transcriptPath = path.join(dir, "s.jsonl");
        const filler = `{"type":"message","content":"${"x".repeat(500)}"}\n`;
        fs.writeFileSync(
          transcriptPath,
          `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Old file title" })}\n` +
            filler.repeat(400)
        );
        const barrier = makePausedReaderFs(1);
        let armSwap = false;
        let swapped = false;
        // The swap happens from inside the first stat call after `armSwap`. That
        // sample only decides whether the JSONL reader is kept or reset and is the
        // identity recorded on the observation; it has nothing to do with the
        // archive/delete lifecycle.
        const statSync = (file, ...args) => {
          const stat = fs.statSync(file, ...args);
          if (armSwap && !swapped) {
            swapped = true;
            armSwap = false;
            const replacement = path.join(dir, "replacement.jsonl");
            fs.writeFileSync(
              replacement,
              `${JSON.stringify({ type: "message", content: "no title here" })}\n`
            );
            fs.renameSync(replacement, transcriptPath);
          }
          return { dev: stat.dev, ino: stat.ino };
        };
        const updates = [];
        const session = {};
        const tracker = createWorkBuddySessionTitleTracker({
          dataDirs: [path.join(dir, "absent")],
          getSession: () => session,
          updateTitle: (id, title) => updates.push(title),
          readerFs: barrier.fs,
          statSync,
          pollMs: 60_000,
        });
        try {
          tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
          await barrier.parked;
          armSwap = true;
          tracker.beginTurn({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
          barrier.resume();
          await tracker.poll();
          // This event sampled the old file, so its own read may still report the
          // old title. What we verify is the next event: once its sample sees the
          // changed identity and the reader is reset, no old title is reported.
          const before = updates.length;
          tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
          await tracker.poll();
          assert.deepEqual(
            updates.slice(before),
            [],
            "the next event must not resurrect the old file's title"
          );
        } finally {
          barrier.resume();
          tracker.clear();
        }
      });
    }
  );

  it("issue #655: the same steps still read the title when the file is not replaced", {
    timeout: 10_000,
  }, async () => {
    await fixture(async (dir) => {
      const transcriptPath = path.join(dir, "s.jsonl");
      const filler = `{"type":"message","content":"${"x".repeat(500)}"}\n`;
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Kept title" })}\n` +
          filler.repeat(400)
      );
      const barrier = makePausedReaderFs(1);
      const updates = [];
      const session = {};
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [path.join(dir, "absent")],
        getSession: () => session,
        updateTitle: (id, title) => updates.push(title),
        readerFs: barrier.fs,
        pollMs: 60_000,
      });
      try {
        tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
        await barrier.parked;
        tracker.beginTurn({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
        barrier.resume();
        await tracker.poll();
        assert.equal(
          updates.at(-1),
          "Kept title",
          "without a replacement the title is read normally"
        );
      } finally {
        barrier.resume();
        tracker.clear();
      }
    });
  });

  it("issue #655: an unreadable file identity resets the reader", async () => {
    await fixture(async (dir) => {
      const transcriptPath = path.join(dir, "s.jsonl");
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Old file title" })}\n`
      );
      let failStat = false;
      const statSync = (file, ...args) => {
        if (failStat) throw new Error("EACCES");
        return fs.statSync(file, ...args);
      };
      const updates = [];
      const session = {};
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [path.join(dir, "absent")],
        getSession: () => session,
        updateTitle: (id, title) => updates.push(title),
        statSync,
        pollMs: 60_000,
      });
      try {
        tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
        await tracker.poll();
        assert.equal(updates.at(-1), "Old file title");
        updates.length = 0;
        // Replace the file, but the identity cannot be confirmed this turn, so
        // the reader must be treated as a different file and reset.
        const replacement = path.join(dir, "replacement.jsonl");
        fs.writeFileSync(
          replacement,
          `${JSON.stringify({ type: "message", content: "no title here" })}\n`
        );
        fs.renameSync(replacement, transcriptPath);
        failStat = true;
        tracker.beginTurn({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
        failStat = false;
        await tracker.poll();
        assert.deepEqual(updates, [], "an unreadable identity must reset the reader");
      } finally {
        tracker.clear();
      }
    });
  });

  it("file identity R1: two failed stat samples at the same path create a new entry", async () => {
    const transcriptPath = path.join(os.tmpdir(), "workbuddy-unreadable.jsonl");
    const entries = [],
      statPaths = [],
      session = {};
    const tracker = createWorkBuddySessionTitleTracker({
      statSync: (file) => {
        statPaths.push(file);
        throw Object.assign(new Error("unreadable transcript"), { code: "EACCES" });
      },
      getSession: () => session,
      readTitle: async (entry) => {
        entries.push(entry);
        return null;
      },
      now: () => 100_000,
      pollMs: 60_000,
    });
    try {
      const input = { sessionId: "s1", rawSessionId: "s1", transcriptPath };
      tracker.track(input);
      await tracker.poll();
      assert.equal(entries.length, 1);
      assert.equal(entries[0].sourceIdentity, null);

      tracker.track(input);
      await tracker.poll();
      assert.deepEqual(statPaths, [transcriptPath, transcriptPath]);
      assert.equal(entries.length, 2);
      assert.equal(entries[1].sourceIdentity, null);
      assert.notStrictEqual(
        entries[1],
        entries[0],
        "two unavailable identities cannot confirm the same source"
      );
    } finally {
      tracker.clear();
    }
  });

  it("issue #655: beginTurn enforces the shared 256 observation cap", () => {
    const sessions = new Map();
    const tracker = createWorkBuddySessionTitleTracker({
      pollMs: 60_000,
      getSession: (id) => {
        if (!sessions.has(id)) sessions.set(id, {});
        return sessions.get(id);
      },
      readTitle: async () => null,
    });
    try {
      for (let i = 0; i < 257; i++)
        tracker.beginTurn({ sessionId: `s${i}`, rawSessionId: `s${i}` });
      assert.equal(tracker.size(), 256);
    } finally {
      tracker.clear();
    }
  });

  it("issue #655: samples the transcript identity once per event", () => {
    let stats = 0;
    const sessions = new Map();
    const tracker = createWorkBuddySessionTitleTracker({
      statSync: (_file, options) => {
        stats++;
        return options?.bigint ? { dev: 1n, ino: 1n } : { dev: 1, ino: 1 };
      },
      getSession: (id) => {
        if (!sessions.has(id)) sessions.set(id, {});
        return sessions.get(id);
      },
      readTitle: async () => null,
      pollMs: 60_000,
    });
    try {
      tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath: "/t.jsonl" });
      assert.equal(stats, 1, "track must sample the identity once");
      tracker.beginTurn({ sessionId: "s1", rawSessionId: "s1", transcriptPath: "/t.jsonl" });
      assert.equal(stats, 2, "beginTurn must sample the identity once");
    } finally {
      tracker.clear();
    }
  });

  it("issue #655: exposes an unknown/active/archived lifecycle re-check", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Name", null, "/project", null, "Pending"]]);
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        getSession: () => ({}),
        pollMs: 60_000,
      });
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      try {
        assert.equal(
          tracker.readArchived({ rawSessionId: "s1", cwd: "/project", transcriptPath }),
          false
        );
        assert.equal(
          tracker.readArchived({ rawSessionId: "missing", cwd: "/project", transcriptPath }),
          null
        );
        assert.equal(
          tracker.readArchived({ rawSessionId: "s1", cwd: "/project" }),
          null,
          "no transcript and no pinned home is unknown"
        );
        updateDatabase(dir, "UPDATE sessions SET status = 'archived' WHERE id = 's1'");
        assert.equal(
          tracker.readArchived({ rawSessionId: "s1", cwd: "/project", transcriptPath }),
          true
        );
      } finally {
        tracker.clear();
      }
    });
  });

  it("issue #655: rate-limits immediate reads to one per poll window", async () => {
    let reads = 0;
    const sessions = new Map();
    const tracker = createWorkBuddySessionTitleTracker({
      pollMs: 60_000,
      getSession: (id) => {
        if (!sessions.has(id)) sessions.set(id, {});
        return sessions.get(id);
      },
      readTitle: async () => {
        reads++;
        return null;
      },
    });
    try {
      for (let i = 0; i < 30; i++) {
        tracker.track({ sessionId: "s1", rawSessionId: "s1" });
        await nextTurn();
      }
      assert.ok(reads >= 1, `expected the first read to happen, got ${reads}`);
      assert.ok(reads <= 2, `expected at most 2 reads, got ${reads}`);
    } finally {
      tracker.clear();
    }
  });

  it("issue #655: evicts the oldest observed session past the 256 cap", async () => {
    const sessions = new Map();
    const updates = [];
    const tracker = createWorkBuddySessionTitleTracker({
      pollMs: 60_000,
      getSession: (id) => {
        if (!sessions.has(id)) sessions.set(id, {});
        return sessions.get(id);
      },
      updateTitle: (id) => updates.push(id),
      readTitle: async () => ({ title: "t" }),
    });
    try {
      for (let i = 0; i < 257; i++) tracker.track({ sessionId: `s${i}`, rawSessionId: `s${i}` });
      assert.equal(tracker.size(), 256);
      await tracker.poll();
      assert.equal(updates.length, 256);
      assert.ok(!updates.includes("s0"), "the oldest observed session is evicted");
    } finally {
      tracker.clear();
    }
  });

  it("issue #655: bounds each JSONL fallback scan to 1 MiB", async () => {
    await fixture(async (dir) => {
      const transcriptPath = path.join(dir, "s1.jsonl");
      const filler = `{"type":"message","content":"${"x".repeat(1000)}"}\n`;
      const fillerBytes = Math.ceil((1.5 * 1024 * 1024) / filler.length);
      fs.writeFileSync(
        transcriptPath,
        filler.repeat(fillerBytes) +
          `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Past one MiB" })}\n`
      );
      const updates = [];
      const session = {};
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [path.join(dir, "absent")],
        getSession: () => session,
        updateTitle: (id, title) => updates.push(title),
        pollMs: 60_000,
      });
      try {
        tracker.track({ sessionId: "s1", rawSessionId: "s1", transcriptPath });
        await tracker.poll();
        assert.deepEqual(
          updates,
          [],
          "a >1 MiB transcript must not publish from an unbounded first scan"
        );
        await tracker.poll();
        assert.deepEqual(updates.at(-1), "Past one MiB");
      } finally {
        tracker.clear();
      }
    });
  });

  it("batches 20 sessions across 2 homes with at most 1 open per needed home and bounded queries", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const home1 = path.join(home, ".workbuddy-ai");
      const home2 = path.join(home, ".workbuddy");
      const rows1 = [];
      const rows2 = [];
      for (let i = 0; i < 20; i++) {
        rows1.push([`s${i}`, `Title ${i}`, null, "/project", null, "Pending"]);
        rows2.push([`b${i}`, `Home2 Title ${i}`, null, "/project", null, "Pending"]);
      }
      createDatabase(home1, rows1);
      createDatabase(home2, rows2);
      for (const [dir, prefix] of [
        [home1, "s"],
        [home2, "b"],
      ]) {
        const db = new DatabaseSync(path.join(dir, "workbuddy.db"));
        db.exec(
          "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, credit_json TEXT)"
        );
        const ins = db.prepare("INSERT INTO session_usage VALUES (?, ?, ?, ?, ?)");
        for (let i = 0; i < 20; i++) ins.run(`${prefix}${i}`, 100 + i * 10, 1000, 1, "secret");
        db.close();
      }

      const openedFiles = [];
      let closes = 0;
      const queries = [];
      const sessions = new Map();
      const titles = new Map();
      const usages = new Map();
      const tracker = createWorkBuddySessionTitleTracker({
        homeDir: home,
        env: {},
        pollMs: 60_000,
        getSession: (id) => sessions.get(id) || null,
        updateTitle: (id, title) => titles.set(id, title),
        updateContextUsage: (id, usage) => usages.set(id, usage),
        openDatabase(filePath) {
          openedFiles.push(filePath);
          const db = new DatabaseSync(filePath, { readOnly: true });
          return {
            prepare(sql) {
              queries.push({ filePath, sql });
              return db.prepare(sql);
            },
            close() {
              closes++;
              db.close();
            },
          };
        },
      });
      try {
        for (let i = 0; i < 20; i++) {
          const id = `s${i}`;
          sessions.set(id, { state: "working" });
          tracker.track({
            sessionId: id,
            rawSessionId: id,
            cwd: "/project",
            transcriptPath: path.join(home1, "projects", "p", `${id}.jsonl`),
          });
        }
        await tracker.poll();
        // Reset after initial track() reads and measure a steady-state poll().
        openedFiles.length = 0;
        closes = 0;
        queries.length = 0;
        titles.clear();
        usages.clear();

        await tracker.poll();
        assert.equal(
          openedFiles.length,
          1,
          "all 20 sessions resolving in home1 should open only 1 handle"
        );
        assert.equal(closes, 1, "opened handle must be closed in finally");
        assert.equal(openedFiles[0], path.join(home1, "workbuddy.db"));
        assert.equal(
          queries.length,
          2,
          "expected 1 batched sessions query + 1 batched session_usage query"
        );
        assert.ok(
          queries.every((q) => !q.sql.includes("credit_json")),
          "must never query credit_json"
        );
        assert.equal(titles.size, 20);
        assert.equal(usages.size, 20);
        assert.equal(titles.get("s19"), "Title 19");
        assert.equal(usages.get("s0").used, 100);

        // Now split 10 sessions in home1 and 10 in home2.
        tracker.clear();
        sessions.clear();
        for (let i = 0; i < 10; i++) {
          sessions.set(`s${i}`, { state: "working" });
          tracker.track({
            sessionId: `s${i}`,
            rawSessionId: `s${i}`,
            cwd: "/project",
            transcriptPath: path.join(home1, "projects", "p", `s${i}.jsonl`),
          });
          sessions.set(`b${i}`, { state: "working" });
          tracker.track({
            sessionId: `b${i}`,
            rawSessionId: `b${i}`,
            cwd: "/project",
            transcriptPath: path.join(home2, "projects", "p", `b${i}.jsonl`),
          });
        }
        await tracker.poll();
        openedFiles.length = 0;
        closes = 0;
        queries.length = 0;
        titles.clear();

        await tracker.poll();
        assert.equal(
          openedFiles.length,
          2,
          "20 sessions across 2 homes should open 1 handle per home"
        );
        assert.equal(closes, 2);
        assert.equal(queries.length, 4, "expected 2 batched queries per home");
        assert.equal(titles.size, 20);
        assert.equal(titles.get("b9"), "Home2 Title 9");
      } finally {
        tracker.clear();
      }
    });
  });

  it("short-circuits fallback homes and resolves owning-home null titles from sibling home", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const owner = path.join(home, ".workbuddy-ai");
      const sibling = path.join(home, ".workbuddy");
      createDatabase(owner, [
        ["resolved", "Owner title", null, "/project", null, "Pending"],
        ["null-title", null, null, "/project", null, "Pending"],
      ]);
      createDatabase(sibling, [
        ["resolved", "Sibling duplicate", null, "/project", null, "archived"],
        ["null-title", "Sibling fallback title", null, "/project", null, "archived"],
      ]);
      for (const [dir, used] of [
        [owner, 250],
        [sibling, 900],
      ]) {
        const db = new DatabaseSync(path.join(dir, "workbuddy.db"));
        db.exec(
          "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER)"
        );
        db.prepare("INSERT INTO session_usage VALUES ('null-title', ?, 1000)").run(used);
        db.prepare("INSERT INTO session_usage VALUES ('resolved', ?, 1000)").run(used);
        db.close();
      }

      // Standalone readWorkBuddyDatabaseSession short-circuits sibling when owner resolves title.
      const standaloneOpens = [];
      const standalone = readWorkBuddyDatabaseSession(
        {
          rawSessionId: "resolved",
          cwd: "/project",
          transcriptPath: path.join(owner, "projects", "p", "resolved.jsonl"),
        },
        {
          homeDir: home,
          env: {},
          openDatabase(filePath) {
            standaloneOpens.push(filePath);
            return new DatabaseSync(filePath, { readOnly: true });
          },
        }
      );
      assert.equal(standalone.title, "Owner title");
      assert.deepEqual(standaloneOpens, [path.join(owner, "workbuddy.db")]);

      // Batched poll omits already-resolved IDs from fallback home queries and keeps
      // archived/contextUsage bound to lifecycleHome when sibling supplies the title.
      const fallbackArgs = [];
      const sessions = new Map([
        ["resolved", { state: "working" }],
        ["null-title", { state: "working" }],
      ]);
      const titles = new Map();
      const usages = new Map();
      const retired = [];
      const tracker = createWorkBuddySessionTitleTracker({
        homeDir: home,
        env: {},
        pollMs: 60_000,
        getSession: (id) => sessions.get(id) || null,
        updateTitle: (id, title) => titles.set(id, title),
        updateContextUsage: (id, usage) => usages.set(id, usage),
        onRetired: (info) => retired.push(info),
        openDatabase(filePath) {
          const db = new DatabaseSync(filePath, { readOnly: true });
          return {
            prepare(sql) {
              const stmt = db.prepare(sql);
              return {
                get: (...args) => stmt.get(...args),
                all(...args) {
                  if (filePath === path.join(sibling, "workbuddy.db")) fallbackArgs.push(args);
                  return stmt.all(...args);
                },
              };
            },
            close() {
              db.close();
            },
          };
        },
      });
      try {
        tracker.track({
          sessionId: "resolved",
          rawSessionId: "resolved",
          cwd: "/project",
          transcriptPath: path.join(owner, "projects", "p", "resolved.jsonl"),
        });
        tracker.track({
          sessionId: "null-title",
          rawSessionId: "null-title",
          cwd: "/project",
          transcriptPath: path.join(owner, "projects", "p", "null-title.jsonl"),
        });
        await tracker.poll();
        fallbackArgs.length = 0;
        titles.clear();
        usages.clear();

        await tracker.poll();
        assert.equal(
          fallbackArgs.length,
          1,
          "sibling home should be queried once for unresolved sessions"
        );
        assert.ok(
          fallbackArgs[0].includes("null-title"),
          "unresolved id must be queried in sibling home"
        );
        assert.ok(
          !fallbackArgs[0].includes("resolved"),
          "already-resolved id must be omitted from fallback query"
        );
        assert.equal(titles.get("resolved"), "Owner title");
        assert.equal(titles.get("null-title"), "Sibling fallback title");
        assert.equal(
          usages.get("null-title").percent,
          25,
          "contextUsage must stay bound to lifecycleHome"
        );
        assert.deepEqual(retired, [], "sibling archive copy must not retire owning-home session");
      } finally {
        tracker.clear();
      }
    });
  });

  it("handles legacy schema fallback and mixed-schema homes in batch mode", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const legacyHome = path.join(home, ".workbuddy-ai");
      const modernHome = path.join(home, ".workbuddy");
      createLegacyDatabase(legacyHome, [
        ["s-legacy", "Legacy batch title", null, "/project", null],
      ]);
      createDatabase(modernHome, [
        ["s-modern", "Modern title", null, "/project", null, "Pending"],
        ["s-archived", "Archived title", null, "/project", null, "archived"],
      ]);
      const db = new DatabaseSync(path.join(modernHome, "workbuddy.db"));
      db.exec(
        "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER)"
      );
      db.prepare("INSERT INTO session_usage VALUES ('s-modern', 0, 0)").run();
      db.close();

      const sessions = new Map([
        ["s-legacy", { state: "working" }],
        ["s-modern", { state: "working" }],
        ["s-archived", { state: "working" }],
      ]);
      const titles = new Map();
      const usages = [];
      const retired = [];
      const openedFiles = [];
      const batchQueries = [];
      const tracker = createWorkBuddySessionTitleTracker({
        homeDir: home,
        env: {},
        pollMs: 60_000,
        now: () => 0,
        getSession: (id) => sessions.get(id) || null,
        updateTitle: (id, title) => titles.set(id, title),
        updateContextUsage: (id, usage) => usages.push([id, usage]),
        onRetired: (info) => retired.push(info),
        openDatabase(filePath) {
          openedFiles.push(filePath);
          const conn = new DatabaseSync(filePath, { readOnly: true });
          return {
            prepare(sql) {
              if (sql.includes("IN (")) batchQueries.push({ filePath, sql });
              return conn.prepare(sql);
            },
            close() {
              conn.close();
            },
          };
        },
      });
      try {
        tracker.track({
          sessionId: "s-legacy",
          rawSessionId: "s-legacy",
          cwd: "/project",
          transcriptPath: path.join(legacyHome, "projects", "p", "s-legacy.jsonl"),
        });
        tracker.track({
          sessionId: "s-modern",
          rawSessionId: "s-modern",
          cwd: "/project",
          transcriptPath: path.join(modernHome, "projects", "p", "s-modern.jsonl"),
        });
        tracker.track({
          sessionId: "s-archived",
          rawSessionId: "s-archived",
          cwd: "/project",
          transcriptPath: path.join(modernHome, "projects", "p", "s-archived.jsonl"),
        });
        assert.equal(openedFiles.length, 0, "track() must not bypass batching when now() < pollMs");
        await tracker.poll();
        assert.equal(openedFiles.length, 2, "batch poll should open each home once");
        assert.ok(batchQueries.length >= 2, "batch poll must execute IN (...) queries");
        assert.equal(titles.get("s-legacy"), "Legacy batch title");
        assert.equal(titles.get("s-modern"), "Modern title");
        assert.deepEqual(
          usages,
          [],
          "0/0 cost-only row must be ignored and legacy home has no session_usage"
        );
        assert.deepEqual(retired, [
          { sessionId: "s-archived", rawSessionId: "s-archived", lifecycleHome: modernHome },
        ]);
      } finally {
        tracker.clear();
      }
    });
  });

  it("isolates malformed rows and failing queries in batch mode and poll()", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const dir = path.join(home, ".workbuddy-ai");
      createDatabase(dir, [
        ["s-good", "Good title", null, "/project", null, "Pending"],
        // SQLite preserves BLOB values as Uint8Array even in TEXT columns,
        // which causes path.normalize inside sameCwd() to throw TypeError.
        ["s-bad-cwd", "Bad cwd title", null, Buffer.from("bad"), null, "Pending"],
      ]);
      const db = new DatabaseSync(path.join(dir, "workbuddy.db"));
      db.exec(
        "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER)"
      );
      db.prepare("INSERT INTO session_usage VALUES ('s-good', 400, 1000)").run();
      db.close();

      const sessions = new Map([
        ["s-good", { state: "working" }],
        ["s-bad-cwd", { state: "working" }],
      ]);
      const titles = new Map();
      const usages = new Map();
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        pollMs: 60_000,
        now: () => 0,
        getSession: (id) => sessions.get(id) || null,
        updateTitle: (id, title) => titles.set(id, title),
        updateContextUsage: (id, usage) => usages.set(id, usage),
      });
      try {
        tracker.track({
          sessionId: "s-bad-cwd",
          rawSessionId: "s-bad-cwd",
          cwd: "/project",
          transcriptPath: path.join(dir, "projects", "p", "s-bad-cwd.jsonl"),
        });
        tracker.track({
          sessionId: "s-good",
          rawSessionId: "s-good",
          cwd: "/project",
          transcriptPath: path.join(dir, "projects", "p", "s-good.jsonl"),
        });
        await tracker.poll();
        assert.equal(titles.get("s-bad-cwd"), undefined, "malformed row must be isolated");
        assert.equal(titles.get("s-good"), "Good title", "sibling session must still resolve");
        assert.equal(usages.get("s-good").percent, 40);
      } finally {
        tracker.clear();
      }

      // If batch reading throws unexpectedly (e.g. non-iterable dataDirs), poll() must
      // not reject and JSONL fallback must still resolve.
      const transcriptPath = path.join(home, "fallback.jsonl");
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "ai-title", sessionId: "s-fallback", aiTitle: "JSONL survived" })}\n`
      );
      const fallbackTitles = new Map();
      const fallbackSession = { state: "working" };
      const resilientTracker = createWorkBuddySessionTitleTracker({
        dataDirs: {
          [Symbol.iterator]() {
            throw new Error("corrupt dataDirs");
          },
        },
        pollMs: 0,
        idlePollMs: Number.NaN,
        now: () => 0,
        getSession: () => fallbackSession,
        updateTitle: (id, title) => fallbackTitles.set(id, title),
      });
      try {
        resilientTracker.track({
          sessionId: "s-fallback",
          rawSessionId: "s-fallback",
          transcriptPath,
        });
        await resilientTracker.poll();
        assert.equal(fallbackTitles.get("s-fallback"), "JSONL survived");
      } finally {
        resilientTracker.clear();
      }
    });
  });

  it("throttles idle and sleeping sessions on scheduled ticks while explicit poll() stays deterministic", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [
        ["s-active", "Active v1", null, "/project", null, "Pending"],
        ["s-idle", "Idle v1", null, "/project", null, "Pending"],
        ["s-sleep", "Sleep v1", null, "/project", null, "Pending"],
      ]);
      let clock = 100_000;
      const sessions = new Map([
        ["s-active", { state: "working" }],
        ["s-idle", { state: "idle" }],
        ["s-sleep", { state: "sleeping" }],
      ]);
      const titles = new Map();
      const tracker = createWorkBuddySessionTitleTracker({
        dataDirs: [dir],
        pollMs: 15,
        idlePollMs: 10_000,
        now: () => clock,
        getSession: (id) => sessions.get(id) || null,
        updateTitle: (id, title) => titles.set(id, title),
      });
      const waitFor = async (predicate) => {
        const until = Date.now() + 2000;
        while (!predicate() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
        assert.ok(predicate());
      };
      try {
        for (const id of ["s-active", "s-idle", "s-sleep"]) {
          tracker.track({
            sessionId: id,
            rawSessionId: id,
            cwd: "/project",
            transcriptPath: path.join(dir, "projects", "p", `${id}.jsonl`),
          });
        }
        await tracker.poll();
        assert.equal(titles.get("s-active"), "Active v1");
        assert.equal(titles.get("s-idle"), "Idle v1");
        assert.equal(titles.get("s-sleep"), "Sleep v1");

        // Update all three titles in SQLite; scheduled ticks should refresh only s-active
        // while clock - lastReadAt < idlePollMs.
        updateDatabase(dir, "UPDATE sessions SET title = 'Active v2' WHERE id = 's-active'");
        updateDatabase(dir, "UPDATE sessions SET title = 'Idle v2' WHERE id = 's-idle'");
        updateDatabase(dir, "UPDATE sessions SET title = 'Sleep v2' WHERE id = 's-sleep'");

        await waitFor(() => titles.get("s-active") === "Active v2");
        await new Promise((r) => setTimeout(r, 45));
        assert.equal(
          titles.get("s-idle"),
          "Idle v1",
          "idle session must be throttled on scheduled ticks"
        );
        assert.equal(
          titles.get("s-sleep"),
          "Sleep v1",
          "sleeping session must be throttled on scheduled ticks"
        );

        // Once idlePollMs elapses, scheduled ticks refresh idle and sleeping sessions.
        clock += 10_000;
        await waitFor(
          () => titles.get("s-idle") === "Idle v2" && titles.get("s-sleep") === "Sleep v2"
        );

        // Explicit tracker.poll() still refreshes idle/sleeping sessions immediately without advancing clock.
        updateDatabase(dir, "UPDATE sessions SET title = 'Idle v3' WHERE id = 's-idle'");
        updateDatabase(dir, "UPDATE sessions SET title = 'Sleep v3' WHERE id = 's-sleep'");
        await tracker.poll();
        assert.equal(
          titles.get("s-idle"),
          "Idle v3",
          "explicit poll() must refresh idle sessions deterministically"
        );
        assert.equal(
          titles.get("s-sleep"),
          "Sleep v3",
          "explicit poll() must refresh sleeping sessions deterministically"
        );
      } finally {
        tracker.clear();
      }
    });
  });
});

describe("WorkBuddy native names through the runtime and snapshots", () => {
  it("keeps real names across follow-up prompts, observes idle renames, and never refreshes activity", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Actual WorkBuddy chat", null, "/project", null]]);
      themeLoader.init(path.join(__dirname, "..", "src"));
      const state = initState({
        theme: themeLoader.loadTheme("clawd"),
        lang: "en",
        pendingPermissions: [],
        playSound() {},
        sendToRenderer() {},
        syncHitWin() {},
        sendToHitWin() {},
        buildContextMenu() {},
        buildTrayMenu() {},
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        mouseStillSince: Date.now(),
        getSessionAliases: () => ({}),
      });
      let enabled = true;
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => enabled,
        workBuddySessionTitleOptions: { dataDirs: [dir], pollMs: 20 },
      });
      const update = (event, title) =>
        runtime.updateSessionFromServer("s1", event === "Stop" ? "attention" : "thinking", event, {
          agentId: "workbuddy",
          profileId: "local",
          rawSessionId: "s1",
          cwd: "/project",
          sessionTitle: title,
          sessionTitleFromPrompt: true,
        });
      const waitFor = async (test) => {
        const until = Date.now() + 2000;
        while (!test() && Date.now() < until) await new Promise((done) => setTimeout(done, 5));
        assert.ok(test());
      };
      try {
        update("UserPromptSubmit", "Prompt text");
        await waitFor(() => state.sessions.get("s1").sessionTitle === "Actual WorkBuddy chat");
        update("UserPromptSubmit", "Different follow-up content");
        assert.equal(state.sessions.get("s1").sessionTitle, "Actual WorkBuddy chat");
        update("Stop");
        const before = {
          updatedAt: state.sessions.get("s1").updatedAt,
          state: state.sessions.get("s1").state,
          event: state.sessions.get("s1").event,
        };
        const db = new DatabaseSync(path.join(dir, "workbuddy.db"));
        db.prepare("UPDATE sessions SET custom_title=? WHERE id=?").run("Renamed while idle", "s1");
        db.close();
        await waitFor(() => state.sessions.get("s1").sessionTitle === "Renamed while idle");
        const session = state.sessions.get("s1");
        assert.equal(session.updatedAt, before.updatedAt);
        assert.equal(session.state, before.state);
        assert.equal(session.event, before.event);
        assert.equal(session.sessionTitleFromPrompt, false);
        assert.equal(
          state.buildSessionSnapshot().sessions.find((s) => s.rawSessionId === "s1").sessionTitle,
          "Renamed while idle"
        );
        enabled = false;
        await nextTurn();
        runtime.clearSessionsByAgent("workbuddy");
        assert.equal(state.sessions.size, 0);
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("does not observe remote, WSL, disabled, ended, or foreign-agent sessions", () => {
    const tracks = [];
    const clears = [];
    const sessions = new Map();
    let enabled = true;
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => ({ sessions }),
      isAgentEnabled: () => enabled,
      updateSession: (id, state, event, opts) => sessions.set(id, { ...opts }),
      workBuddySessionTitleTracker: {
        track: (...args) => tracks.push(args),
        clear: (...args) => clears.push(args),
      },
    });
    try {
      for (const opts of [
        { profileId: "remote" },
        { host: "remote-host" },
        { wslDistro: "Ubuntu" },
        { headless: true },
      ]) {
        runtime.updateSessionFromServer("s1", "working", "PreToolUse", {
          agentId: "workbuddy",
          ...opts,
        });
      }
      enabled = false;
      runtime.updateSessionFromServer("s1", "working", "PreToolUse", { agentId: "workbuddy" });
      enabled = true;
      runtime.updateSessionFromServer("s1", "idle", "SessionEnd", { agentId: "workbuddy" });
      runtime.updateSessionFromServer("s1", "working", "PreToolUse", { agentId: "other" });
      assert.deepEqual(tracks, []);
      assert.deepEqual(clears, [["s1"]]);
    } finally {
      runtime.cleanup();
    }
  });

  it("issue #655: retires an archived local card and drops late hooks until unarchived", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Archived soon", null, "/project", null, "archived"]]);
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      const { state, sounds } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [dir], pollMs: 3_600_000 },
      });
      const opts = (extra) => runtimeWorkBuddyOptions({ transcriptPath, ...extra });
      try {
        runtime.updateSessionFromServer("s1", "thinking", "UserPromptSubmit", opts());
        await nextTurn();
        assert.equal(state.sessions.get("s1"), undefined);
        assert.deepEqual(
          sounds.filter((name) => name === "complete"),
          [],
          "archive retirement is not a completion"
        );

        assert.strictEqual(
          runtime.updateSessionFromServer("s1", "attention", "Stop", opts()),
          false
        );
        assert.strictEqual(
          runtime.updateSessionFromServer("s1", "notification", "Notification", opts()),
          false
        );
        assert.strictEqual(
          runtime.updateSessionFromServer("s1", "thinking", "UserPromptSubmit", opts()),
          false
        );
        assert.equal(state.sessions.get("s1"), undefined);

        updateDatabase(dir, "UPDATE sessions SET status = 'Pending' WHERE id = 's1'");
        assert.notStrictEqual(
          runtime.updateSessionFromServer("s1", "thinking", "UserPromptSubmit", opts()),
          false
        );
        assert.ok(state.sessions.get("s1"), "unarchived activity rebuilds the card");
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: never suppresses late hooks for remote, WSL, headless, or foreign agents", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Archived", null, "/project", null, "archived"]]);
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [dir], pollMs: 3_600_000 },
      });
      try {
        runtime.updateSessionFromServer(
          "s1",
          "thinking",
          "UserPromptSubmit",
          runtimeWorkBuddyOptions({ transcriptPath })
        );
        await nextTurn();
        assert.equal(state.sessions.get("s1"), undefined);
        for (const extra of [
          { host: "remote-host" },
          { wslDistro: "Ubuntu" },
          { headless: true },
          { agentId: "codex" },
        ]) {
          const result = runtime.updateSessionFromServer(
            "s1",
            "thinking",
            "UserPromptSubmit",
            runtimeWorkBuddyOptions(extra)
          );
          assert.notStrictEqual(result, false, `must not suppress ${JSON.stringify(extra)}`);
        }
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: suppression follows the stored session's sticky scope, not just this event", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Archived", null, "/project", null, "archived"]]);
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [dir], pollMs: 3_600_000 },
      });
      const opts = (extra) => runtimeWorkBuddyOptions({ transcriptPath, ...extra });
      try {
        runtime.updateSessionFromServer("s1", "thinking", "UserPromptSubmit", opts());
        await nextTurn();
        assert.equal(state.sessions.get("s1"), undefined);
        // Re-create the same raw id as a headless session; it is out of scope
        // for archive suppression.
        assert.notStrictEqual(
          runtime.updateSessionFromServer("s1", "working", "PreToolUse", opts({ headless: true })),
          false
        );
        assert.equal(state.sessions.get("s1").headless, true);
        // The next event omits headless; the stored session keeps it, so the
        // effective scope is still headless and must not be suppressed.
        assert.notStrictEqual(
          runtime.updateSessionFromServer("s1", "working", "PreToolUse", opts()),
          false
        );
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: clears the retired set when the WorkBuddy integration is removed", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Archived", null, "/project", null, "archived"]]);
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [dir], pollMs: 3_600_000 },
      });
      const opts = () => runtimeWorkBuddyOptions({ transcriptPath });
      try {
        runtime.updateSessionFromServer("s1", "thinking", "UserPromptSubmit", opts());
        await nextTurn();
        assert.strictEqual(
          runtime.updateSessionFromServer("s1", "attention", "Stop", opts()),
          false
        );
        runtime.clearSessionsByAgent("workbuddy");
        assert.notStrictEqual(
          runtime.updateSessionFromServer("s1", "thinking", "UserPromptSubmit", opts()),
          false
        );
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: a rebuilt card survives the observer read, even with a sibling archive copy", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (home) => {
      const owner = path.join(home, ".workbuddy-ai");
      const sibling = path.join(home, ".workbuddy");
      createDatabase(owner, [["s1", null, null, "/project", null, "archived"]]);
      createDatabase(sibling, [["s1", null, null, "/project", null, "archived"]]);
      const { state } = makeRuntimeState();
      // The sibling comes first, so only the pinned owning home can tell that
      // this conversation was unarchived.
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [sibling, owner], pollMs: 3_600_000 },
      });
      const transcriptPath = path.join(owner, "projects", "p", "s1.jsonl");
      const tracker = runtime.getWorkBuddySessionTitleTracker();
      try {
        runtime.updateSessionFromServer(
          "s1",
          "thinking",
          "UserPromptSubmit",
          runtimeWorkBuddyOptions({ transcriptPath })
        );
        await nextTurn();
        assert.equal(
          state.sessions.get("s1"),
          undefined,
          "the owning home's archive retires the card"
        );
        updateDatabase(owner, "UPDATE sessions SET status = 'Pending' WHERE id = 's1'");
        // The late hook omits the transcript path; only the pinned home can tell
        // that this conversation is alive again.
        assert.notStrictEqual(
          runtime.updateSessionFromServer(
            "s1",
            "thinking",
            "UserPromptSubmit",
            runtimeWorkBuddyOptions()
          ),
          false
        );
        assert.ok(state.sessions.get("s1"), "the pinned owning home restores the card");
        // Let the observer actually read before trusting the rebuilt card; a
        // path-less read must stay unknown rather than fall back to the sibling.
        await tracker.poll();
        assert.ok(
          state.sessions.get("s1"),
          "the rebuilt card is still there after the observer read"
        );
        assert.notStrictEqual(
          runtime.updateSessionFromServer(
            "s1",
            "thinking",
            "UserPromptSubmit",
            runtimeWorkBuddyOptions()
          ),
          false
        );
        assert.ok(state.sessions.get("s1"), "the following event is accepted normally");
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: a SessionStart cannot bypass the database read rate limit", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Name", null, "/project", null, "Pending"]]);
      let opens = 0;
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: {
          dataDirs: [dir],
          pollMs: 60_000,
          now: () => 1_000_000,
          openDatabase: (file) => {
            opens++;
            return new DatabaseSync(file, { readOnly: true });
          },
        },
      });
      try {
        for (let i = 0; i < 30; i++) {
          runtime.updateSessionFromServer(
            "s1",
            "thinking",
            "UserPromptSubmit",
            runtimeWorkBuddyOptions()
          );
          runtime.updateSessionFromServer("s1", "idle", "SessionStart", runtimeWorkBuddyOptions());
        }
        assert.ok(opens >= 1, `expected the first read to happen, got ${opens}`);
        assert.ok(opens <= 2, `expected at most 2 database reads, got ${opens}`);
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: an unreadable transcript identity keeps the database rate limit", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Name", null, "/project", null, "Pending"]]);
      let opens = 0;
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: {
          dataDirs: [dir],
          pollMs: 60_000,
          now: () => 1_000_000,
          openDatabase: (file) => {
            opens++;
            return new DatabaseSync(file, { readOnly: true });
          },
        },
      });
      const missing = path.join(dir, "projects", "p", "s1.jsonl"); // never created
      try {
        for (let i = 0; i < 30; i++) {
          runtime.updateSessionFromServer(
            "s1",
            "thinking",
            "UserPromptSubmit",
            runtimeWorkBuddyOptions({ transcriptPath: missing })
          );
        }
        assert.ok(opens >= 1, `expected the first read to happen, got ${opens}`);
        assert.ok(opens <= 2, `expected at most 2 database reads, got ${opens}`);
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: a late hook without a transcript is still gated by the pinned home", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      createDatabase(dir, [["s1", "Archived", null, "/project", null, "archived"]]);
      const transcriptPath = path.join(dir, "projects", "p", "s1.jsonl");
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [dir], pollMs: 3_600_000 },
      });
      try {
        runtime.updateSessionFromServer(
          "s1",
          "thinking",
          "UserPromptSubmit",
          runtimeWorkBuddyOptions({ transcriptPath })
        );
        await nextTurn();
        assert.equal(state.sessions.get("s1"), undefined);
        // The late hook carries no transcript; only the home pinned when the
        // card retired can still prove the row is archived, so it is dropped.
        assert.strictEqual(
          runtime.updateSessionFromServer("s1", "attention", "Stop", runtimeWorkBuddyOptions()),
          false
        );
        assert.equal(state.sessions.get("s1"), undefined);
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: every-turn SessionStart keeps the 256 observation cap", {
    skip: !DatabaseSync,
  }, async () => {
    await fixture(async (dir) => {
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [path.join(dir, "absent")], pollMs: 3_600_000 },
      });
      const tracker = runtime.getWorkBuddySessionTitleTracker();
      try {
        for (let i = 0; i < 257; i++) {
          runtime.updateSessionFromServer(`s${i}`, "idle", "SessionStart", {
            agentId: "workbuddy",
            profileId: "local",
            rawSessionId: `s${i}`,
            cwd: "/project",
          });
        }
        assert.equal(tracker.size(), 256);
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });

  it("issue #655: keeps JSONL progress across every-turn SessionStart for long transcripts", async () => {
    await fixture(async (dir) => {
      const transcriptPath = path.join(dir, "s1.jsonl");
      const filler = `{"type":"message","content":"${"x".repeat(80)}"}\n`;
      const fillerBytes = Math.ceil((3 * 1024 * 1024) / filler.length);
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "Native across turns" })}\n` +
          filler.repeat(fillerBytes)
      );
      const { state } = makeRuntimeState();
      const runtime = createAgentRuntimeMain({
        updateSession: state.updateSession,
        getStateRuntime: () => state,
        isAgentEnabled: () => true,
        workBuddySessionTitleOptions: { dataDirs: [path.join(dir, "absent")], pollMs: 3_600_000 },
      });
      const tracker = runtime.getWorkBuddySessionTitleTracker();
      try {
        for (let turn = 0; turn < 6; turn++) {
          runtime.updateSessionFromServer(
            "s1",
            "thinking",
            "UserPromptSubmit",
            runtimeWorkBuddyOptions({ transcriptPath })
          );
          runtime.updateSessionFromServer(
            "s1",
            "idle",
            "SessionStart",
            runtimeWorkBuddyOptions({ transcriptPath })
          );
          // Drive the reads deterministically instead of waiting on the timer.
          await tracker.poll();
        }
        assert.equal(state.sessions.get("s1").sessionTitle, "Native across turns");
      } finally {
        runtime.cleanup();
        state.cleanup();
      }
    });
  });
});
