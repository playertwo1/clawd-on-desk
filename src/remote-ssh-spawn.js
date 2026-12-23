"use strict";

// Shared Remote SSH subprocess transport lifecycle (deploy, Node probe, shell detect).
// Leaf module: depends only on command encoding, shell-byte decoding, and Node framing.

const { prepareSshCommandArguments, REMOTE_COMMAND_DECODE_EXIT } = require("./remote-ssh-command");
const { decodeShellBytes } = require("./remote-ssh-decode");
const { writeNodeFrameSafely } = require("./remote-ssh-node-launch");

const DRAIN_TIMEOUT_MS = 5000;
const DECODE_FAIL_PREFIX =
  "Remote base64 is unavailable or could not decode the command (-d/-D/--decode). Install base64 on the remote and retry.\n";
const AMBIGUOUS_STDERR_RX = /(?:^|\s)EOF(?:\s|$)|connection (?:closed|reset)|broken pipe/i;

function isAmbiguousMutation(mutation, stdinError, payload) {
  if (!mutation) return false;
  if (stdinError !== null || payload.timedOut === true || payload.signal != null) return true;
  if (payload.code === 0) return false;
  return (
    payload.code === 255 ||
    (payload.code == null && !payload.spawnError) ||
    AMBIGUOUS_STDERR_RX.test(payload.stderr)
  );
}

function spawnAndWait(spawn, command, args, opts = {}) {
  const {
    stdin,
    env,
    timeoutMs = 60000,
    runtime,
    role = command,
    stdio = ["pipe", "pipe", "pipe"],
    mutation = false,
    resolveOnSpawnError = false,
    prepareCommand = true,
    profile,
    platform = process.platform,
    errorLabel = "Remote SSH child",
    drainTimeoutMessage = `${errorLabel} did not close after timeout`,
    operationTimeoutMessage = `${errorLabel} exceeded its operation deadline`,
  } = opts;

  return new Promise((resolve, reject) => {
    let child;
    let transportArgs;
    const managed = !!(runtime && typeof runtime.spawnManagedTransportChild === "function");
    const childOptions = {
      env: { ...process.env, LANG: "C", LC_ALL: "C", ...(env || {}) },
      stdio,
      windowsHide: true,
    };

    try {
      transportArgs = prepareCommand
        ? prepareSshCommandArguments(command, args, { profile, platform })
        : args;
      child = managed
        ? runtime.spawnManagedTransportChild({
            role,
            tool: command,
            args: transportArgs,
            options: childOptions,
          })
        : spawn(command, transportArgs, childOptions);
    } catch (err) {
      if (managed || !resolveOnSpawnError) return reject(err);
      return resolve({
        code: -1,
        signal: null,
        stdout: "",
        stderr: (err && err.message) || "spawn failed",
        spawnError: true,
      });
    }

    if (!managed && runtime && typeof runtime.registerChild === "function") {
      runtime.registerChild(child);
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let done = false;
    let exitCode = null;
    let exitSignal = null;
    let processError = null;
    let stdinError = null;
    let timedOut = false;
    let drainTimer = null;

    const callHook = (method, arg) => {
      if (runtime && typeof runtime[method] === "function") {
        try {
          runtime[method](arg);
        } catch {}
      }
    };
    const unregister = () => {
      if (!managed && runtime && typeof runtime.unregisterChild === "function") {
        runtime.unregisterChild(child);
      }
    };
    const killChild = () => {
      if (!managed) {
        try {
          child.kill();
        } catch {}
      }
    };
    const clearTimers = () => {
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
    };
    const makeError = (message, name, code, extra) =>
      Object.assign(new Error(message), { name, code, role, tool: command, ...extra });

    const timer = setTimeout(() => {
      if (done) return;
      timedOut = true;
      killChild();
      drainTimer = setTimeout(() => {
        if (done) return;
        const err = makeError(
          drainTimeoutMessage,
          "TransportUndrainedError",
          "transport_drain_timeout",
          {
            timedOut: true,
            drainVerified: false,
            ...(mutation ? { recoveryCode: "manual_lock_inspection_required" } : {}),
          }
        );
        done = true;
        clearTimeout(timer);
        if (managed || mutation) {
          callHook("invalidateManagedOperation", err);
          return reject(err);
        }
        // Retain undrained ordinary child until late close proves it exited.
        resolve({
          code: exitCode,
          signal: exitSignal,
          stdout: decodeShellBytes(stdoutChunks),
          stderr: decodeShellBytes(stderrChunks),
          timedOut: true,
          drainVerified: false,
        });
      }, DRAIN_TIMEOUT_MS);
    }, timeoutMs);

    if (child.stdout) child.stdout.on("data", (d) => stdoutChunks.push(d));
    if (child.stderr) child.stderr.on("data", (d) => stderrChunks.push(d));
    child.on("error", (err) => {
      processError = err;
    });
    child.on("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
    });
    child.on("close", (code, signal) => {
      if (done) return unregister();
      const stdout = decodeShellBytes(stdoutChunks);
      const stderr = decodeShellBytes(stderrChunks);
      done = true;
      clearTimers();
      if (managed && timedOut) {
        const err = makeError(
          operationTimeoutMessage,
          "TransportOperationTimeoutError",
          "transport_operation_timeout",
          {
            timedOut: true,
            drainVerified: true,
            ...(mutation ? { recoveryCode: "manual_lock_inspection_required" } : {}),
          }
        );
        callHook("settleManagedTimeoutAfterClose", err);
        return reject(err);
      }
      const payload = {
        code: stdinError ? -1 : exitCode === null ? code : exitCode,
        signal: exitSignal === null ? signal : exitSignal,
        stdout,
        stderr:
          stderr ||
          (stdinError && `${stdinError.code || "stdin_write_failed"}: ${stdinError.message}`) ||
          (processError && processError.message) ||
          "",
        ...(stdinError ? { stdinError: true } : {}),
        ...(processError ? { spawnError: true } : {}),
        ...(timedOut ? { timedOut: true, drainVerified: true } : {}),
      };
      if (prepareCommand && transportArgs !== args && payload.code === REMOTE_COMMAND_DECODE_EXIT) {
        payload.commandDecodeFailed = true;
        payload.stderr = DECODE_FAIL_PREFIX + payload.stderr;
      }
      unregister();
      if (isAmbiguousMutation(mutation, stdinError, payload)) {
        const err = makeError(
          "Remote SSH mutation completed with an unknown transport result",
          "TransportUnknownResultError",
          "transport_unknown_result",
          {
            exitCode: payload.code,
            signal: payload.signal,
            drainVerified: true,
            recoveryCode: "manual_lock_inspection_required",
            ...(payload.timedOut ? { timedOut: true } : {}),
          }
        );
        callHook("invalidateManagedOperation", err);
        return reject(err);
      }
      if (managed && runtime && typeof runtime.assertTransportActive === "function") {
        try {
          runtime.assertTransportActive();
        } catch (err) {
          return reject(err);
        }
      }
      resolve(payload);
    });

    if (child.stdin) {
      if (Array.isArray(stdio) && stdio[0] === "ignore" && stdin === undefined) {
        try {
          child.stdin.end();
        } catch {}
      } else {
        writeNodeFrameSafely(child, stdin, {
          onError: (err) => {
            if (done) return;
            stdinError = err;
            killChild();
          },
        });
      }
    }
  });
}

module.exports = { DRAIN_TIMEOUT_MS, spawnAndWait };
