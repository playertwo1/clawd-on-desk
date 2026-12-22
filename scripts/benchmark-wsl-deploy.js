#!/usr/bin/env node
"use strict";

// Before-and-after benchmark comparing 107 sequential per-file spawns
// (pipeFileToWsl) against 1 tar stream spawn (pipeEntriesArchiveToWsl)
// using real `bash -c` subprocesses on the full hooks/ payload.

const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const { collectHookFiles, pipeEntriesArchiveToWsl, pipeFileToWsl } = require("../src/wsl-deploy");

const HOOKS_DIR = path.join(__dirname, "..", "hooks");

function createLocalBashSpawn(counter) {
  return (_command, args, options) => {
    counter.count += 1;
    // args = ["-d", distro, "--", "bash", "-c", cmd]
    const bashIndex = args.indexOf("bash");
    const bashArgs = bashIndex >= 0 ? args.slice(bashIndex + 1) : ["-c", args.at(-1)];
    return childProcess.spawn("bash", bashArgs, options);
  };
}

async function runSequentialBaseline(entries, destDir) {
  const counter = { count: 0 };
  const spawn = createLocalBashSpawn(counter);
  const start = performance.now();
  for (const entry of entries) {
    const res = await pipeFileToWsl("Ubuntu", destDir, entry.relativePath, entry.content, {
      spawn,
    });
    if (!res.ok)
      throw new Error(`sequential baseline failed on ${entry.relativePath}: ${res.error}`);
  }
  const durationMs = performance.now() - start;
  return { spawns: counter.count, durationMs };
}

async function runTarStream(entries, destDir) {
  const counter = { count: 0 };
  const spawn = createLocalBashSpawn(counter);
  const start = performance.now();
  const res = await pipeEntriesArchiveToWsl("Ubuntu", destDir, entries, { spawn });
  if (!res.ok) throw new Error(`tar stream failed: ${res.error}`);
  const durationMs = performance.now() - start;
  return { spawns: counter.count, durationMs };
}

async function main() {
  const entries = collectHookFiles(HOOKS_DIR);
  const totalBytes = entries.reduce(
    (sum, entry) => sum + Buffer.byteLength(entry.content, "utf8"),
    0
  );
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-wsl-bench-"));
  const baselineDir = path.join(tempRoot, "baseline");
  const tarDir = path.join(tempRoot, "tar");

  try {
    const baseline = await runSequentialBaseline(entries, baselineDir);
    const streamed = await runTarStream(entries, tarDir);

    const baselineFiles = fs.readdirSync(baselineDir).sort();
    const tarFiles = fs.readdirSync(tarDir).sort();
    if (baselineFiles.length !== entries.length || tarFiles.length !== entries.length) {
      throw new Error(
        `extracted file count mismatch: baseline=${baselineFiles.length}, tar=${tarFiles.length}, expected=${entries.length}`
      );
    }

    const reductionPct = ((baseline.durationMs - streamed.durationMs) / baseline.durationMs) * 100;
    const speedup = baseline.durationMs / streamed.durationMs;

    console.log("WSL Deploy Copy Benchmark (local bash transport, full hooks/ payload)");
    console.log(`Payload: ${entries.length} files, ${totalBytes.toLocaleString("en-US")} bytes`);
    console.log(
      `Before (sequential pipeFileToWsl):     ${baseline.spawns} spawns, ${baseline.durationMs.toFixed(1)} ms`
    );
    console.log(
      `After  (single pipeEntriesArchiveToWsl): ${streamed.spawns} spawn,  ${streamed.durationMs.toFixed(1)} ms`
    );
    console.log(`Spawn reduction: ${baseline.spawns} -> ${streamed.spawns}`);
    console.log(
      `Wall-clock reduction: ${reductionPct.toFixed(1)}% (${speedup.toFixed(1)}x faster)`
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
