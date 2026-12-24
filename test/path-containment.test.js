"use strict";

const assert = require("node:assert");
const path = require("node:path");
const { describe, it } = require("node:test");
const { isPathInsideDir } = require("../src/path-containment");
const themeAssetsCache = require("../src/theme-assets-cache");

describe("isPathInsideDir", () => {
  it("allows nested paths and equal root paths", () => {
    assert.strictEqual(isPathInsideDir("/tmp/themes", "/tmp/themes/a/b.svg", path.posix), true);
    assert.strictEqual(isPathInsideDir("/tmp/themes", "/tmp/themes", path.posix), true);
    assert.strictEqual(isPathInsideDir("C:\\themes", "C:\\themes\\a\\b.svg", path.win32), true);
    assert.strictEqual(isPathInsideDir("C:\\themes", "C:\\themes", path.win32), true);
  });

  it("rejects sibling prefixes and parent traversals", () => {
    assert.strictEqual(isPathInsideDir("/tmp/themes", "/tmp/themes-evil/a.svg", path.posix), false);
    assert.strictEqual(
      isPathInsideDir("/tmp/themes", "/tmp/themes/../etc/passwd", path.posix),
      false
    );
    assert.strictEqual(isPathInsideDir("C:\\themes", "C:\\themes-evil\\a.svg", path.win32), false);
    assert.strictEqual(isPathInsideDir("C:\\themes", "D:\\themes\\a.svg", path.win32), false);
  });

  it("handles POSIX and Windows filesystem roots", () => {
    assert.strictEqual(isPathInsideDir("/", "/tmp/foo", path.posix), true);
    assert.strictEqual(isPathInsideDir("/", "/", path.posix), true);
    assert.strictEqual(isPathInsideDir("C:\\", "C:\\foo", path.win32), true);
    assert.strictEqual(isPathInsideDir("C:\\", "C:\\", path.win32), true);
  });

  it("returns false for empty strings and null/undefined inputs without throwing", () => {
    assert.strictEqual(isPathInsideDir("", "/tmp/foo", path.posix), false);
    assert.strictEqual(isPathInsideDir("/tmp", "", path.posix), false);
    assert.strictEqual(isPathInsideDir(null, "/tmp/foo", path.posix), false);
    assert.strictEqual(isPathInsideDir("/tmp", null, path.posix), false);
    assert.strictEqual(isPathInsideDir(undefined, undefined, path.posix), false);
  });

  it("is re-exported by theme-assets-cache", () => {
    assert.strictEqual(themeAssetsCache.isPathInsideDir, isPathInsideDir);
  });
});
