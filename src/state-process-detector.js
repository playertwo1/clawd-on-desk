// src/state-process-detector.js — Process liveness checks and startup agent process detection

const { getStartupRecoveryProcessNames } = require("../agents/registry");

function createProcessDetector(kernel, { kill } = {}) {
  const { ctx } = kernel;
  const _kill = kill || ctx.processKill || process.kill.bind(process);
  let _detectInFlight = false;

  function isProcessAlive(pid) {
    try {
      _kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM";
    }
  }

  function detectRunningAgentProcesses(callback) {
    if (_detectInFlight) return;
    _detectInFlight = true;
    const done = (result) => {
      _detectInFlight = false;
      callback(result);
    };
    // Skip the system call when every integration is disabled, then build the
    // query from each enabled agent's explicit conservative detection surface.
    if (typeof ctx.hasAnyEnabledAgent === "function" && !ctx.hasAnyEnabledAgent()) {
      done(false);
      return;
    }
    const isEnabled =
      typeof ctx.isAgentEnabled === "function"
        ? (agentId) => ctx.isAgentEnabled(agentId)
        : () => true;
    const processEntries = getStartupRecoveryProcessNames().filter(
      (entry) => entry && entry.name && entry.agentId && isEnabled(entry.agentId)
    );
    // Preserve node-shaped CLI detection only as a weak keep-awake fallback.
    // A match here never creates a session or publishes a task-level state.
    const commandLineNeedles = [
      { agentId: "claude-code", needle: "claude-code" },
      { agentId: "codex", needle: "codex" },
      { agentId: "copilot-cli", needle: "copilot" },
      { agentId: "codebuddy", needle: "codebuddy" },
      { agentId: "kimi-cli", needle: "kimi-code" },
      // Current ZCode runtimes use resources/glm/zcode.cjs app-server; only the
      // cmdline token disambiguates the working process from the GUI shell.
      { agentId: "zcode", needle: "zcode.cjs", processName: "zcode.exe" },
    ].filter((entry) => isEnabled(entry.agentId));
    const posixCommandLineNeedles = [
      { agentId: "pi", needle: "@earendil-works/pi-coding-agent" },
      { agentId: "pi", needle: "pi-coding-agent/dist/cli.js" },
      { agentId: "omp", needle: "@oh-my-pi/pi-coding-agent" },
    ].filter((entry) => isEnabled(entry.agentId));
    const platformCommandLineNeedles =
      process.platform === "win32"
        ? commandLineNeedles
        : [...commandLineNeedles, ...posixCommandLineNeedles];
    if (processEntries.length === 0 && platformCommandLineNeedles.length === 0) {
      done(false);
      return;
    }
    const { execFile, exec } = require("child_process");
    if (process.platform === "win32") {
      // Registry declarations are source-controlled literals. External input
      // must never be spliced into this WQL filter.
      const names = [...new Set(processEntries.map((entry) => String(entry.name).toLowerCase()))];
      const quotedNames = names.map((name) => `'${name.replace(/'/g, "''")}'`).join(",");
      const quotedNeedles = platformCommandLineNeedles
        .map((entry) => `'${entry.needle.replace(/'/g, "''")}'`)
        .join(",");
      const psScript =
        `$names = @(${quotedNames}); ` +
        `$nodeNeedles = @(${quotedNeedles}); ` +
        `$nodeNeedleNames = @(${platformCommandLineNeedles.map((entry) => `'${String(entry.processName || "node.exe").replace(/'/g, "''")}'`).join(",")}); ` +
        "$nameFilters = $names | ForEach-Object { \"Name='$_'\" }; " +
        "$nodeFilters = for ($i = 0; $i -lt $nodeNeedles.Length; $i++) { \"(Name='$($nodeNeedleNames[$i])' AND CommandLine LIKE '%$($nodeNeedles[$i])%')\" }; " +
        "$filter = (@($nameFilters) + @($nodeFilters)) -join ' OR '; " +
        "$match = Get-CimInstance Win32_Process -Filter $filter | Select-Object -First 1; " +
        "if ($match) { $match.ProcessId }";
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => done(!err && /\d+/.test(stdout))
      );
    } else {
      const shellQuote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;
      const regexEscape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const exactClauses = [...new Set(processEntries.map((entry) => String(entry.name)))].map(
        (name) => `pgrep -x ${shellQuote(name)}`
      );
      const markerPattern = platformCommandLineNeedles
        .map((entry) => regexEscape(entry.needle))
        .join("|");
      const clauses = markerPattern
        ? [`pgrep -f ${shellQuote(markerPattern)}`, ...exactClauses]
        : exactClauses;
      exec(clauses.join(" || "), { timeout: 3000 }, (err) => done(!err));
    }
  }

  return {
    isProcessAlive,
    detectRunningAgentProcesses,
  };
}

module.exports = { createProcessDetector };
