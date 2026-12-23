"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readCodexThreadName, readCodexThreadNames } = require("../hooks/codex-session-index");

describe("Codex session index titles", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-titles-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads each requested session's latest nonempty name, ignoring malformed and unrelated records", () => {
    const records = [
      { id: "one", thread_name: "Old" },
      { id: "two", thread_name: "Second" },
      { id: "one", thread_name: "  Renamed  " },
      { id: "one", thread_name: " " },
      { id: "foreign", thread_name: "Excluded" },
    ];
    fs.writeFileSync(
      path.join(dir, "session_index.jsonl"),
      "broken partial record\n" + records.map(JSON.stringify).join("\n") + '\n{"id":"one",'
    );
    assert.deepStrictEqual(
      readCodexThreadNames(["codex:one", "two", "missing", null], { codexDir: dir }),
      new Map([
        ["one", "Renamed"],
        ["two", "Second"],
      ])
    );
    assert.strictEqual(readCodexThreadName("codex:one", { codexDir: dir }), "Renamed");
    assert.strictEqual(readCodexThreadName("missing", { codexDir: dir }), null);
  });

  it("respects the bounded tail read", () => {
    const last = JSON.stringify({ id: "recent", thread_name: "Newest" }) + "\n";
    fs.writeFileSync(
      path.join(dir, "session_index.jsonl"),
      JSON.stringify({ id: "old", thread_name: "Outside tail" }) + "\n" + last
    );
    assert.deepStrictEqual(
      readCodexThreadNames(["old", "recent"], { codexDir: dir, maxBytes: Buffer.byteLength(last) }),
      new Map([["recent", "Newest"]])
    );
  });

  it("returns no title when the index is missing or corrupt", () => {
    assert.deepStrictEqual(readCodexThreadNames(["one"], { codexDir: dir }), new Map());
    fs.writeFileSync(path.join(dir, "session_index.jsonl"), "{broken");
    assert.strictEqual(readCodexThreadName("one", { codexDir: dir }), null);
  });

  it("issue #1103: defaults both readers to a 512 KiB tail", () => {
    const old = JSON.stringify({ id: "old", thread_name: "Outside default tail" }) + "\n";
    const recent = JSON.stringify({ id: "recent", thread_name: "Inside default tail" }) + "\n";
    fs.writeFileSync(path.join(dir, "session_index.jsonl"), old + "\n".repeat(600 * 1024) + recent);
    const options = { codexDir: dir };
    assert.deepStrictEqual(
      readCodexThreadNames(["old", "recent"], options),
      new Map([["recent", "Inside default tail"]])
    );
    assert.strictEqual(readCodexThreadName("old", options), null);
    assert.strictEqual(readCodexThreadName("recent", options), "Inside default tail");
  });

  it("issue #1103: strips a single prefix when the index id itself starts with codex", () => {
    fs.writeFileSync(
      path.join(dir, "session_index.jsonl"),
      JSON.stringify({
        id: "codex:edge",
        thread_name: "Prefixed index id",
      }) + "\n"
    );
    assert.strictEqual(
      readCodexThreadName("codex:codex:edge", { codexDir: dir }),
      "Prefixed index id"
    );
  });

  it("reuses cached titles with zero openSync or readSync calls when the index is unchanged", () => {
    const indexFile = path.join(dir, "session_index.jsonl");
    fs.writeFileSync(
      indexFile,
      [
        JSON.stringify({ id: "one", thread_name: "First" }),
        JSON.stringify({ id: "two", thread_name: "Second" }),
      ].join("\n") + "\n"
    );
    const settled = new Date(Date.now() - 1000);
    fs.utimesSync(indexFile, settled, settled);

    const originalOpenSync = fs.openSync;
    const originalReadSync = fs.readSync;
    let openCount = 0;
    let readCount = 0;
    const trackedFds = new Set();

    fs.openSync = function (file, ...args) {
      const fd = originalOpenSync.call(this, file, ...args);
      if (path.resolve(String(file)) === path.resolve(indexFile)) {
        openCount++;
        trackedFds.add(fd);
      }
      return fd;
    };
    fs.readSync = function (fd, ...args) {
      if (trackedFds.has(fd)) readCount++;
      return originalReadSync.call(this, fd, ...args);
    };

    try {
      assert.deepStrictEqual(
        readCodexThreadNames(["codex:one"], { codexDir: dir }),
        new Map([["one", "First"]])
      );
      assert.strictEqual(openCount, 1);
      assert.strictEqual(readCount, 1);

      openCount = 0;
      readCount = 0;
      assert.deepStrictEqual(
        readCodexThreadNames(["codex:one", "two"], { codexDir: dir }),
        new Map([
          ["one", "First"],
          ["two", "Second"],
        ])
      );
      assert.strictEqual(readCodexThreadName("two", { codexDir: dir }), "Second");
      assert.strictEqual(openCount, 0);
      assert.strictEqual(readCount, 0);
    } finally {
      fs.openSync = originalOpenSync;
      fs.readSync = originalReadSync;
    }
  });

  it("reads only newly appended bytes on /rename and completes split UTF-8 trailing fragments", () => {
    const indexFile = path.join(dir, "session_index.jsonl");
    const padding =
      Array.from({ length: 50 }, (_, idx) =>
        JSON.stringify({ id: `pad-${idx}`, thread_name: `Padding thread ${idx}` })
      ).join("\n") + "\n";
    const initialLine = JSON.stringify({ id: "one", thread_name: "Initial" }) + "\n";
    const renameLineBuf = Buffer.from(
      JSON.stringify({ id: "one", thread_name: "重命名 🎉" }) + "\n",
      "utf8"
    );
    // Split in the middle of a multi-byte UTF-8 character.
    const splitAt = renameLineBuf.indexOf(Buffer.from("重", "utf8")) + 1;
    const part1 = renameLineBuf.subarray(0, splitAt);
    const part2 = renameLineBuf.subarray(splitAt);

    fs.writeFileSync(indexFile, Buffer.concat([Buffer.from(padding + initialLine, "utf8"), part1]));
    assert.strictEqual(readCodexThreadName("codex:one", { codexDir: dir }), "Initial");

    const originalOpenSync = fs.openSync;
    const originalReadSync = fs.readSync;
    const trackedFds = new Set();
    const readCalls = [];

    fs.openSync = function (file, ...args) {
      const fd = originalOpenSync.call(this, file, ...args);
      if (path.resolve(String(file)) === path.resolve(indexFile)) trackedFds.add(fd);
      return fd;
    };
    fs.readSync = function (fd, buffer, offset, length, position) {
      if (trackedFds.has(fd)) readCalls.push({ length, position });
      return originalReadSync.call(this, fd, buffer, offset, length, position);
    };

    try {
      const prevSize = fs.statSync(indexFile).size;
      fs.appendFileSync(indexFile, part2);
      assert.strictEqual(readCodexThreadName("codex:one", { codexDir: dir }), "重命名 🎉");
      assert.strictEqual(readCalls.length, 1);
      assert.ok(readCalls[0].position >= prevSize - 64 && readCalls[0].position <= prevSize);
      assert.strictEqual(readCalls[0].position + readCalls[0].length, prevSize + part2.length);
      assert.ok(readCalls[0].length < prevSize, "incremental read must not re-read the whole file");
    } finally {
      fs.openSync = originalOpenSync;
      fs.readSync = originalReadSync;
    }
  });

  it("evicts cached entries that fall behind the maxBytes tail window after appends", () => {
    const indexFile = path.join(dir, "session_index.jsonl");
    const first = JSON.stringify({ id: "old", thread_name: "Old title" }) + "\n";
    const second = JSON.stringify({ id: "mid", thread_name: "Mid title" }) + "\n";
    const third = JSON.stringify({ id: "new", thread_name: "New title" }) + "\n";
    const maxBytes = Buffer.byteLength(second) + Buffer.byteLength(third);

    fs.writeFileSync(indexFile, first + second);
    assert.deepStrictEqual(
      readCodexThreadNames(["old", "mid"], { codexDir: dir, maxBytes }),
      new Map([
        ["old", "Old title"],
        ["mid", "Mid title"],
      ])
    );

    fs.appendFileSync(indexFile, third);
    assert.deepStrictEqual(
      readCodexThreadNames(["old", "mid", "new"], { codexDir: dir, maxBytes }),
      new Map([
        ["mid", "Mid title"],
        ["new", "New title"],
      ])
    );

    // Appending more than maxBytes triggers a bounded reload rather than reading from old offset.
    const huge =
      "\n".repeat(maxBytes + 16) + JSON.stringify({ id: "latest", thread_name: "Latest" }) + "\n";
    fs.appendFileSync(indexFile, huge);
    assert.deepStrictEqual(
      readCodexThreadNames(["old", "mid", "new", "latest"], { codexDir: dir, maxBytes }),
      new Map([["latest", "Latest"]])
    );
  });

  it("reloads after truncation, same-size rewrite, file replacement, and deletion", () => {
    const indexFile = path.join(dir, "session_index.jsonl");
    const lineA = JSON.stringify({ id: "one", thread_name: "Title AAAA" }) + "\n";
    const lineB = JSON.stringify({ id: "one", thread_name: "Title BBBB" }) + "\n";
    assert.strictEqual(Buffer.byteLength(lineA), Buffer.byteLength(lineB));

    // Initial load
    fs.writeFileSync(
      indexFile,
      lineA + JSON.stringify({ id: "two", thread_name: "Second" }) + "\n"
    );
    assert.deepStrictEqual(
      readCodexThreadNames(["one", "two"], { codexDir: dir }),
      new Map([
        ["one", "Title AAAA"],
        ["two", "Second"],
      ])
    );

    // Truncation (smaller size)
    fs.writeFileSync(indexFile, lineA);
    assert.deepStrictEqual(
      readCodexThreadNames(["one", "two"], { codexDir: dir }),
      new Map([["one", "Title AAAA"]])
    );

    // Same-size rewrite with bumped mtime
    const beforeStat = fs.statSync(indexFile);
    fs.writeFileSync(indexFile, lineB);
    const bumpedTime = new Date(beforeStat.mtimeMs + 2000);
    fs.utimesSync(indexFile, bumpedTime, bumpedTime);
    assert.strictEqual(readCodexThreadName("one", { codexDir: dir }), "Title BBBB");

    // In-place larger rewrite (same inode, larger size, overwritten bytes)
    fs.writeFileSync(
      indexFile,
      JSON.stringify({ id: "one", thread_name: "In-place larger rewrite title" }) + "\n"
    );
    assert.strictEqual(
      readCodexThreadName("one", { codexDir: dir }),
      "In-place larger rewrite title"
    );

    // Atomic replacement (new inode)
    const replacement = path.join(dir, "session_index.jsonl.tmp");
    fs.writeFileSync(replacement, JSON.stringify({ id: "one", thread_name: "Replaced" }) + "\n");
    fs.renameSync(replacement, indexFile);
    assert.strictEqual(readCodexThreadName("one", { codexDir: dir }), "Replaced");

    // Deletion clears cache and returns empty map
    fs.unlinkSync(indexFile);
    assert.deepStrictEqual(readCodexThreadNames(["one"], { codexDir: dir }), new Map());
  });

  it("reloads same-size in-place overwrites within the same timestamp tick", () => {
    const indexFile = path.join(dir, "session_index.jsonl");
    const lineA = JSON.stringify({ id: "one", thread_name: "A" }) + "\n";
    const lineB = JSON.stringify({ id: "one", thread_name: "B" }) + "\n";
    assert.strictEqual(Buffer.byteLength(lineA), Buffer.byteLength(lineB));

    fs.writeFileSync(indexFile, lineA);
    const frozenStat = fs.statSync(indexFile);
    const originalStatSync = fs.statSync;
    fs.statSync = function (file, ...args) {
      const stat = originalStatSync.call(this, file, ...args);
      if (path.resolve(String(file)) === path.resolve(indexFile)) {
        return new Proxy(stat, {
          get(target, prop) {
            if (prop === "mtimeMs") return frozenStat.mtimeMs;
            if (prop === "ctimeMs") return frozenStat.ctimeMs;
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return stat;
    };

    try {
      assert.strictEqual(readCodexThreadName("one", { codexDir: dir }), "A");
      fs.writeFileSync(indexFile, lineB);
      assert.strictEqual(readCodexThreadName("one", { codexDir: dir }), "B");
    } finally {
      fs.statSync = originalStatSync;
    }
  });

  it("bounds cached paths to avoid unbounded memory growth across CODEX_HOME switches", () => {
    const dirs = [];
    const settled = new Date(Date.now() - 1000);
    try {
      for (let i = 0; i < 9; i++) {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), `codex-lru-${i}-`));
        dirs.push(d);
        const indexFile = path.join(d, "session_index.jsonl");
        fs.writeFileSync(
          indexFile,
          JSON.stringify({ id: `s${i}`, thread_name: `Title ${i}` }) + "\n"
        );
        fs.utimesSync(indexFile, settled, settled);
      }

      for (let i = 0; i < 9; i++) {
        assert.strictEqual(readCodexThreadName(`s${i}`, { codexDir: dirs[i] }), `Title ${i}`);
      }

      const originalOpenSync = fs.openSync;
      const openedFiles = [];
      fs.openSync = function (file, ...args) {
        openedFiles.push(path.resolve(String(file)));
        return originalOpenSync.call(this, file, ...args);
      };

      try {
        // dirs[8] (most recent) should still be cached.
        assert.strictEqual(readCodexThreadName("s8", { codexDir: dirs[8] }), "Title 8");
        assert.strictEqual(openedFiles.length, 0);

        // dirs[0] (oldest of 9) should have been evicted and reopen on read.
        assert.strictEqual(readCodexThreadName("s0", { codexDir: dirs[0] }), "Title 0");
        assert.deepStrictEqual(openedFiles, [path.resolve(dirs[0], "session_index.jsonl")]);
      } finally {
        fs.openSync = originalOpenSync;
      }
    } finally {
      for (const d of dirs) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });
});
