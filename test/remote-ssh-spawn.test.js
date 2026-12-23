"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Writable } = require("node:stream");

const { DRAIN_TIMEOUT_MS, spawnAndWait } = require("../src/remote-ssh-spawn");
const { REMOTE_COMMAND_DECODE_EXIT } = require("../src/remote-ssh-command");

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    writes: [],
    ended: false,
    end(data) {
      this.ended = true;
      if (data !== undefined) this.writes.push(data);
    },
  };
  child.kills = 0;
  child.kill = () => {
    child.kills += 1;
  };
  return child;
}

test("DRAIN_TIMEOUT_MS is 5000ms", () => {
  assert.equal(DRAIN_TIMEOUT_MS, 5000);
});

test("ordinary drain timeout retains decoded output and unregisters child on late close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = makeFakeChild();
  const tracked = new Set();
  const runtime = {
    registerChild: (c) => tracked.add(c),
    unregisterChild: (c) => tracked.delete(c),
  };

  const pending = spawnAndWait(() => child, "ssh", ["host", "echo hi"], {
    timeoutMs: 20,
    runtime,
  });

  child.stdout.emit("data", Buffer.from("partial-out"));
  child.stderr.emit("data", Buffer.from("partial-err"));

  t.mock.timers.tick(20);
  assert.equal(child.kills, 1);
  assert.ok(tracked.has(child));

  t.mock.timers.tick(DRAIN_TIMEOUT_MS);
  const result = await pending;
  assert.equal(result.timedOut, true);
  assert.equal(result.drainVerified, false);
  assert.equal(result.stdout, "partial-out");
  assert.equal(result.stderr, "partial-err");
  assert.ok(tracked.has(child), "undrained child must stay registered until close");

  child.emit("close", null, "SIGTERM");
  assert.equal(tracked.size, 0, "late close must unregister retained child");
});

test("ordinary timeout closing before drain deadline sets timedOut and drainVerified", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = makeFakeChild();
  const tracked = new Set();
  const runtime = {
    registerChild: (c) => tracked.add(c),
    unregisterChild: (c) => tracked.delete(c),
  };

  const pending = spawnAndWait(() => child, "ssh", ["host", "sleep 10"], {
    timeoutMs: 25,
    runtime,
  });

  t.mock.timers.tick(25);
  child.stdout.emit("data", Buffer.from("out"));
  child.emit("exit", null, "SIGTERM");
  child.emit("close", null, "SIGTERM");

  const result = await pending;
  assert.equal(result.timedOut, true);
  assert.equal(result.drainVerified, true);
  assert.equal(result.stdout, "out");
  assert.equal(tracked.size, 0);
});

test("managed drain timeout rejects with TransportUndrainedError metadata", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = makeFakeChild();
  let invalidated = null;
  const runtime = {
    spawnManagedTransportChild: () => child,
    invalidateManagedOperation: (err) => {
      invalidated = err;
    },
  };

  const pending = spawnAndWait(null, "ssh", ["host", "probe"], {
    timeoutMs: 15,
    runtime,
    role: "custom-probe",
    errorLabel: "Custom SSH probe",
  });
  const rejected = assert.rejects(pending, (err) => {
    assert.equal(err.name, "TransportUndrainedError");
    assert.equal(err.code, "transport_drain_timeout");
    assert.equal(err.timedOut, true);
    assert.equal(err.drainVerified, false);
    assert.equal(err.role, "custom-probe");
    assert.equal(err.tool, "ssh");
    assert.equal(err.message, "Custom SSH probe did not close after timeout");
    return true;
  });

  t.mock.timers.tick(15);
  assert.equal(child.kills, 0, "managed child must not be force-killed");
  t.mock.timers.tick(DRAIN_TIMEOUT_MS);
  await rejected;
  assert.ok(invalidated);
  assert.equal(invalidated.code, "transport_drain_timeout");
});

test("managed timeout closing before drain deadline rejects with TransportOperationTimeoutError", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = makeFakeChild();
  let settled = null;
  const runtime = {
    spawnManagedTransportChild: () => child,
    settleManagedTimeoutAfterClose: (err) => {
      settled = err;
    },
  };

  const pending = spawnAndWait(null, "ssh", ["host", "probe"], {
    timeoutMs: 15,
    runtime,
    role: "custom-probe",
    errorLabel: "Custom SSH probe",
  });
  const rejected = assert.rejects(pending, (err) => {
    assert.equal(err.name, "TransportOperationTimeoutError");
    assert.equal(err.code, "transport_operation_timeout");
    assert.equal(err.timedOut, true);
    assert.equal(err.drainVerified, true);
    assert.equal(err.role, "custom-probe");
    assert.equal(err.tool, "ssh");
    assert.equal(err.message, "Custom SSH probe exceeded its operation deadline");
    return true;
  });

  t.mock.timers.tick(15);
  child.emit("close", 0, null);
  await rejected;
  assert.ok(settled);
  assert.equal(settled.code, "transport_operation_timeout");
});

test("resolveOnSpawnError controls ordinary spawn throw handling while managed always rejects", async () => {
  const boom = new Error("ENOENT ssh");
  const resolved = await spawnAndWait(
    () => {
      throw boom;
    },
    "ssh",
    ["host", "true"],
    { resolveOnSpawnError: true }
  );
  assert.equal(resolved.code, -1);
  assert.equal(resolved.spawnError, true);
  assert.equal(resolved.stderr, "ENOENT ssh");

  await assert.rejects(
    spawnAndWait(
      () => {
        throw boom;
      },
      "ssh",
      ["host", "true"],
      { resolveOnSpawnError: false }
    ),
    (err) => err === boom
  );

  await assert.rejects(
    spawnAndWait(null, "ssh", ["host", "true"], {
      resolveOnSpawnError: true,
      runtime: {
        spawnManagedTransportChild: () => {
          throw boom;
        },
      },
    }),
    (err) => err === boom
  );
});

test("stdio ignore ends stdin safely without failing when end throws", async () => {
  const child = makeFakeChild();
  let endCalls = 0;
  child.stdin = {
    end() {
      endCalls += 1;
      throw new Error("stdin already closed");
    },
  };
  let seenOptions = null;
  const pending = spawnAndWait(
    (_cmd, _args, opts) => {
      seenOptions = opts;
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("Linux\n"));
        child.emit("close", 0, null);
      });
      return child;
    },
    "ssh",
    ["host", "uname -s"],
    { stdio: ["ignore", "pipe", "pipe"], prepareCommand: false }
  );

  const result = await pending;
  assert.deepEqual(seenOptions.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(endCalls, 1);
  assert.equal(result.code, 0);
  assert.equal(result.stdinError, undefined);
});

test("prepareCommand encodes multiline commands and annotates REMOTE_COMMAND_DECODE_EXIT", async () => {
  const profile = { host: "gw", tunnelMode: "stdio" };
  let seenArgs = null;
  const result = await spawnAndWait(
    (_cmd, args) => {
      seenArgs = args;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from("base64: not found"));
        child.emit("close", REMOTE_COMMAND_DECODE_EXIT, null);
      });
      return child;
    },
    "ssh",
    ["gw", "line1\nline2"],
    { profile, platform: "linux", prepareCommand: true }
  );

  assert.doesNotMatch(seenArgs.at(-1), /[\r\n]/);
  assert.equal(result.commandDecodeFailed, true);
  assert.match(result.stderr, /Remote base64 is unavailable/);

  let rawArgs = null;
  const raw = await spawnAndWait(
    (_cmd, args) => {
      rawArgs = args;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.emit("close", REMOTE_COMMAND_DECODE_EXIT, null);
      });
      return child;
    },
    "ssh",
    ["gw", "line1\nline2"],
    { profile, platform: "linux", prepareCommand: false }
  );
  assert.equal(rawArgs.at(-1), "line1\nline2");
  assert.equal(raw.commandDecodeFailed, undefined);
});

test("mutation uncertainty rejects with TransportUnknownResultError and recoveryCode", async () => {
  const child = makeFakeChild();
  child.stdin = new Writable({
    write(_chunk, _enc, cb) {
      cb(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    },
  });
  child.kill = () => {
    queueMicrotask(() => child.emit("close", 0, null));
  };

  await assert.rejects(
    spawnAndWait(() => child, "ssh", ["host", "mutate"], {
      stdin: "frame\n",
      mutation: true,
      role: "deploy-step",
    }),
    (err) => {
      assert.equal(err.name, "TransportUnknownResultError");
      assert.equal(err.code, "transport_unknown_result");
      assert.equal(err.recoveryCode, "manual_lock_inspection_required");
      assert.equal(err.role, "deploy-step");
      assert.equal(err.tool, "ssh");
      return true;
    }
  );
});
