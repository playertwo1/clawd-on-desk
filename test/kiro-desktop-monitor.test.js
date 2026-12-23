"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {
  KiroDesktopLogMonitor,
  RECORD_TYPES: T,
  fileIdentity,
} = require("../agents/kiro-desktop-log-monitor");

// Poll temporary session files using an injected clock and owned timers.
function fixture(t) {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "kiro-desktop-monitor-"));
  let now = Date.now();
  const records = [],
    timers = new Map();
  let timerId = 0;
  const monitor = new KiroDesktopLogMonitor({
    sessionsDir,
    now: () => now,
    onRecord: (record) => records.push(record),
    setInterval(callback) {
      timers.set(++timerId, callback);
      return timerId;
    },
    clearInterval(id) {
      timers.delete(id);
    },
  });
  t.after(() => {
    monitor.stop();
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });
  function file(id, contents = "", mtime = now) {
    const dir = path.join(sessionsDir, "bucket", id);
    fs.mkdirSync(dir, { recursive: true });
    const filename = path.join(dir, "messages.jsonl");
    fs.writeFileSync(filename, contents);
    fs.writeFileSync(
      path.join(dir, "session.json"),
      JSON.stringify({ workspacePaths: ["/project"] })
    );
    fs.utimesSync(filename, mtime / 1000, mtime / 1000);
    return filename;
  }
  function line(type = T.PENDING, fields = {}, timestamp = now) {
    return (
      JSON.stringify({
        id: "record",
        timestamp,
        payload: {
          type,
          executionId: "e",
          toolCallId: "tool",
          consentRound: 1,
          interactionType: "tool_approval",
          question: "执行吗？",
          ...fields,
        },
      }) + "\n"
    );
  }
  return {
    monitor,
    records,
    timers,
    file,
    line,
    advance(ms) {
      now += ms;
    },
  };
}

test("kiro-desktop: initial files baseline without replay, including incomplete UTF-8 tail", async (t) => {
  const f = fixture(t),
    filename = f.file("sess_a", f.line() + f.line(T.RESOLVED).slice(0, -1));
  await f.monitor.start();
  await f.monitor.poll();
  assert.deepEqual(f.records, []);
  assert.equal([...f.monitor.files.values()][0].offset, Buffer.byteLength(f.line()));
  fs.appendFileSync(
    filename,
    "\n" + f.line(T.PENDING, { consentRound: 2, question: "回答\u0000这个问题" })
  );
  await f.monitor.poll();
  assert.deepEqual(
    f.records.map((r) => r.type),
    [T.RESOLVED, T.PENDING]
  );
  assert.equal(f.records[1].question, "回答这个问题");
  assert.equal(f.records[1].cwd, "/project");
});

test("kiro-desktop: new files read from zero and skip old, malformed, unsupported or incomplete records", async (t) => {
  const f = fixture(t);
  await f.monitor.start();
  const contents = [
    f.line(T.PENDING, {}, Date.now() - 6000),
    "bad json\n",
    f.line(T.PENDING, { interactionType: "unknown" }),
    f.line(T.PENDING, { executionId: null }),
    f.line(T.PENDING, { consentRound: null }),
    f.line(T.PENDING, { question: null }),
    f.line(T.TURN_END, { stopReason: "cancelled", boundarySource: "observed" }),
    f.line(),
  ].join("");
  f.file("sess_new", contents);
  await f.monitor.discover();
  await f.monitor.poll();
  assert.deepEqual(
    f.records.map((r) => r.type),
    [T.TURN_END, T.PENDING]
  );
});

test("kiro-desktop: partial multibyte records finish once without corrupting text or byte offsets", async (t) => {
  const f = fixture(t);
  const filename = f.file("sess_a");
  await f.monitor.start();
  const bytes = Buffer.from(f.line(T.PENDING, { question: "你好🌈" }));
  const split = bytes.indexOf(Buffer.from("🌈")) + 2;
  fs.appendFileSync(filename, bytes.subarray(0, split));
  await f.monitor.poll();
  assert.equal(f.records.length, 0);
  fs.appendFileSync(filename, bytes.subarray(split));
  await f.monitor.poll();
  await f.monitor.poll();
  assert.equal(f.records.length, 1);
  assert.equal(f.records[0].question, "你好🌈");
  assert.equal([...f.monitor.files.values()][0].offset, bytes.length);
});

test("kiro-desktop: overlong lines are discarded across polls and each file has its own 1 MB budget", async (t) => {
  const f = fixture(t),
    large = f.file("sess_large"),
    other = f.file("sess_other");
  await f.monitor.start();
  fs.appendFileSync(large, "x".repeat(2 * 1024 * 1024 + 13) + "\n" + f.line());
  fs.appendFileSync(other, f.line());
  await f.monitor.poll();
  assert.deepEqual(
    f.records.map((r) => r.sessionId),
    ["sess_other"]
  );
  assert.equal(f.monitor.files.get(large).offset, 1024 * 1024);
  await f.monitor.poll();
  await f.monitor.poll();
  assert.equal(f.records.filter((r) => r.sessionId === "sess_large").length, 1);
});

for (const mode of ["identity", "shorter", "same-size-boundary"]) {
  test(`kiro-desktop: rewrite detection rebaselines ${mode} without replay`, async (t) => {
    const f = fixture(t),
      filename = f.file("sess_a", f.line());
    await f.monitor.start();
    if (mode === "identity") {
      fs.renameSync(filename, filename + ".old");
      fs.writeFileSync(filename, f.line());
    }
    if (mode === "shorter") fs.writeFileSync(filename, "");
    if (mode === "same-size-boundary") {
      const data = fs.readFileSync(filename);
      data[data.length - 1] = 32;
      fs.writeFileSync(filename, data);
    }
    await f.monitor.poll();
    assert.deepEqual(f.records, [{ type: T.REBASELINE, sessionId: "sess_a" }]);
    fs.appendFileSync(filename, "\n" + f.line(T.PENDING, { consentRound: 2 }));
    await f.monitor.poll();
    assert.equal(f.records.at(-1).consentRound, 2);
  });
}

test("kiro-desktop: discovery tracks newest 64, untracks evicted files, and resumes LRU offsets", async (t) => {
  const f = fixture(t);
  const filenames = Array.from({ length: 65 }, (_, index) =>
    f.file(`sess_${String(index).padStart(2, "0")}`, "", Date.now() - index * 1000)
  );
  await f.monitor.start();
  assert.equal(f.monitor.files.size, 64);
  assert.equal(f.monitor.files.has(filenames[64]), false);
  fs.appendFileSync(filenames[0], f.line());
  await f.monitor.poll();
  assert.equal(f.records.length, 1);
  const old = Date.now() - 100000;
  fs.utimesSync(filenames[0], old / 1000, old / 1000);
  await f.monitor.discover();
  assert.equal(f.records.at(-1).type, T.UNTRACKED);
  assert.equal(f.records.at(-1).sessionId, "sess_00");
  const fresh = Date.now();
  fs.utimesSync(filenames[0], fresh / 1000, fresh / 1000);
  await f.monitor.discover();
  f.records.length = 0;
  await f.monitor.poll();
  assert.deepEqual(f.records, []);
  f.advance(25 * 60 * 60 * 1000);
  await f.monitor.discover();
  assert.equal(f.monitor.files.size, 0);
  assert.equal(f.records.filter((r) => r.type === T.UNTRACKED).length, 64);
});

test("kiro-desktop: retirement cache is bounded and restart clears offsets and timers", async (t) => {
  const f = fixture(t);
  await f.monitor.start();
  for (let batch = 0; batch < 9; batch++) {
    for (let index = 0; index < 64; index++) f.file(`sess_${batch}_${index}`);
    await f.monitor.discover();
    f.advance(25 * 60 * 60 * 1000);
    await f.monitor.discover();
  }
  assert.ok(f.monitor.retired.size <= 500);
  f.monitor.stop();
  assert.equal(f.timers.size, 0);
  assert.equal(f.monitor.retired.size, 0);
  f.file("sess_restart", f.line());
  await f.monitor.start();
  await f.monitor.poll();
  assert.equal(f.records.filter((r) => r.type === T.PENDING).length, 0);
  assert.equal(f.timers.size, 2);
  assert.equal(fileIdentity({ ino: 0, birthtimeMs: 42 }), "birth:42");
});

test("kiro-desktop: a disappearing baseline file does not prevent polling or later discovery", async (t) => {
  const f = fixture(t),
    filename = f.file("sess_race");
  const originalOpen = fs.promises.open;
  let fail = true;
  t.mock.method(fs.promises, "open", async function open(file, ...args) {
    if (file === filename && fail) {
      fail = false;
      const error = new Error("removed during discovery");
      error.code = "ENOENT";
      throw error;
    }
    return originalOpen.call(this, file, ...args);
  });
  await assert.doesNotReject(() => f.monitor.start());
  assert.equal(f.timers.size, 2);
  assert.equal(f.monitor.files.size, 0);
  fs.appendFileSync(filename, f.line());
  await f.monitor.discover();
  await f.monitor.poll();
  assert.equal(f.records.length, 1);
});

test("kiro-desktop: skips fs.promises.open for settled idle files and caches session.json", async (t) => {
  const f = fixture(t),
    filename = f.file("sess_idle", f.line());
  await f.monitor.start();
  let opens = 0;
  let workspaceReads = 0;
  const origOpen = fs.promises.open;
  const origReadFile = fs.promises.readFile;
  t.mock.method(fs.promises, "open", async function open(target, ...args) {
    if (target === filename) opens++;
    return origOpen.call(this, target, ...args);
  });
  t.mock.method(fs.promises, "readFile", async function readFile(target, ...args) {
    if (String(target).endsWith("session.json")) workspaceReads++;
    return origReadFile.call(this, target, ...args);
  });

  // Advance past the 1s idle boundary window; unchanged file must skip open().
  f.advance(2000);
  await f.monitor.poll();
  await f.monitor.poll();
  assert.equal(opens, 0, "settled idle files must not be opened");

  // Append twice: session.json is read once and cached on the second write.
  fs.appendFileSync(filename, f.line(T.PENDING, { consentRound: 2 }));
  await f.monitor.poll();
  fs.appendFileSync(filename, f.line(T.PENDING, { consentRound: 3 }));
  await f.monitor.poll();
  assert.equal(f.records.length, 2);
  assert.equal(workspaceReads, 1, "unchanged session.json must be cached across writes");

  // Updating session.json invalidates the workspace cache.
  const sessionPath = path.join(path.dirname(filename), "session.json");
  fs.writeFileSync(sessionPath, JSON.stringify({ workspacePaths: ["/project-updated"] }));
  fs.appendFileSync(filename, f.line(T.PENDING, { consentRound: 4 }));
  await f.monitor.poll();
  assert.equal(workspaceReads, 2);
  assert.equal(f.records.at(-1).cwd, "/project-updated");
});

test("kiro-desktop: single-flight guards coalesce overlapping calls and stop() fences in-flight I/O", async (t) => {
  const f = fixture(t),
    filename = f.file("sess_fence", f.line());
  await f.monitor.start();
  fs.appendFileSync(filename, f.line(T.PENDING, { consentRound: 2 }));

  const origOpen = fs.promises.open;
  let openCalls = 0;
  let releaseOpen;
  let markOpenEntered;
  const openEntered = new Promise((resolve) => {
    markOpenEntered = resolve;
  });
  const openGate = new Promise((resolve) => {
    releaseOpen = resolve;
  });
  t.mock.method(fs.promises, "open", async function open(target, ...args) {
    if (target === filename) {
      openCalls++;
      markOpenEntered();
      await openGate;
    }
    return origOpen.call(this, target, ...args);
  });

  const p1 = f.monitor.poll();
  const p2 = f.monitor.poll();
  assert.strictEqual(p1, p2, "overlapping poll() calls must coalesce via single-flight guard");
  await openEntered;
  f.monitor.stop();
  releaseOpen();
  await p1;

  assert.equal(openCalls, 1);
  assert.equal(f.records.length, 0, "stop() must fence late emissions from in-flight poll");
  assert.equal(f.monitor.files.size, 0);
});
