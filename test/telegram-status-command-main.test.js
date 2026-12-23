"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createTelegramApprovalMain } = require("../src/telegram-approval-main");

const MAIN_JS = path.join(__dirname, "..", "src", "main.js");

test("Telegram /status command uses the full diagnostic view by default", () => {
  const mainSource = fs.readFileSync(MAIN_JS, "utf8");
  assert.match(
    mainSource,
    /createTelegramApprovalMain/,
    "main.js should wire createTelegramApprovalMain"
  );

  const diagnosticCalls = [];
  const formatCalls = [];
  const tgMain = createTelegramApprovalMain({
    settingsController: {
      get: (key) => {
        if (key === "tgApproval") return { allowedTgUserId: "1", targetSessionKey: "telegram:2" };
        if (key === "lang") return "en";
        return null;
      },
    },
    getUserDataDir: () => os.tmpdir(),
    buildTelegramStatusDiagnostic: (payload) => {
      diagnosticCalls.push(payload);
      return { ok: true };
    },
    formatTelegramStatusDiagnostic: (diagnostic, opts) => {
      formatCalls.push({ diagnostic, opts });
      return "STATUS_ALL";
    },
  });

  assert.equal(tgMain.handleTelegramNativeCommand({ command: "help", args: "" }), null);
  assert.equal(tgMain.handleTelegramNativeCommand({ command: "status", args: "" }), "STATUS_ALL");
  assert.equal(diagnosticCalls.length, 1);
  assert.equal(
    diagnosticCalls[0].all,
    true,
    "/status should request full diagnostic view by default"
  );
  assert.equal(formatCalls.length, 1);
  assert.equal(
    formatCalls[0].opts.all,
    true,
    "/status should format full diagnostic view by default"
  );
});
