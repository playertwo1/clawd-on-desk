"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { SUPPORTED_LANGS } = require("../src/i18n");
const { checkLocalServer } = require("../src/doctor-detectors/local-server");
const { checkPermissionBubblePolicy } = require("../src/doctor-detectors/permission-bubble-policy");
const { checkThemeHealth } = require("../src/doctor-detectors/theme-health");
const { checkPrefsReadability } = require("../src/doctor-detectors/prefs-readability");
const { checkFeishuApproval } = require("../src/doctor-detectors/feishu-approval");
const { checkRemoteSshIngress, checkRemoteSshIsolation } = require("../src/doctor");
const { redactDoctorResult, formatDiagnosticReport } = require("../src/doctor-report");

const ROOT = path.join(__dirname, "..");
const SETTINGS_I18N = path.join(ROOT, "src", "settings-i18n.js");
const SETTINGS_DOCTOR_MODAL = path.join(ROOT, "src", "settings-doctor-modal.js");

function loadSettingsStrings() {
  const context = {};
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(SETTINGS_I18N, "utf8"), context);
  return context.ClawdSettingsI18n.STRINGS;
}

function loadModalHooks() {
  let source = fs.readFileSync(SETTINGS_DOCTOR_MODAL, "utf8");
  const anchor = "  root.ClawdSettingsDoctorModal = {";
  assert.ok(source.includes(anchor), "modal public API anchor not found");
  source = source.replace(
    anchor,
    "  root.__doctorModalTestHooks = {\n" +
      "    agentStatusLabel,\n" +
      "    agentDetailText,\n" +
      "    agentHintText,\n" +
      "    agentTechnicalDetailsText,\n" +
      "    renderAgentRows,\n" +
      "    renderCheckList,\n" +
      "    renderModalBody,\n" +
      "    resolveLocalizedText,\n" +
      "    setState: (patch) => Object.assign(state, patch),\n" +
      "  };\n" +
      anchor
  );
  const context = {
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
  };
  context.globalThis = context;
  context.window = context;
  vm.runInNewContext(source, context);
  return context.__doctorModalTestHooks;
}

function makeCore(strings, lang) {
  const dict = strings[lang];
  return {
    helpers: {
      t: (key) => dict[key] || key,
      escapeHtml: (value) =>
        String(value == null ? "" : value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;"),
    },
  };
}

function stripHiddenTechBodies(html) {
  return html.replace(
    /<div class="doctor-tech-body settings-disclosure-body"[^>]*\binert\b[^>]*>[\s\S]*?<\/div><\/div><\/div>/g,
    ""
  );
}

const STRINGS = loadSettingsStrings();
const HOOKS = loadModalHooks();

const ALL_AGENT_STATUSES = [
  "ok",
  "not-connected",
  "broken-path",
  "config-corrupt",
  "needs-review",
  "legacy-path",
  "duplicate-entry",
  "disabled",
  "manual-managed",
  "manual-only",
  "not-managed",
  "not-installed",
  "source-script-missing",
];

describe("doctor localization, recovery banners, and technical details", () => {
  it("renders localized status badges for every agent status enum across all 7 locales with zero kebab-case slugs visible", () => {
    HOOKS.setState({
      checksLoading: false,
      techExpansionOverrides: new Map(),
      checkExpansionOverrides: new Map(),
    });
    const check = {
      id: "agent-integrations",
      status: "warning",
      level: "warning",
      details: ALL_AGENT_STATUSES.map((status, index) => ({
        agentId: `agent-${index}`,
        agentName: `Agent ${index}`,
        status,
        level: status === "ok" ? null : "warning",
      })),
    };

    for (const lang of SUPPORTED_LANGS) {
      const core = makeCore(STRINGS, lang);
      const html = HOOKS.renderAgentRows(core, check);
      const visible = stripHiddenTechBodies(html);
      for (const slug of ALL_AGENT_STATUSES) {
        const label = HOOKS.agentStatusLabel(core, slug);
        assert.ok(label && label.trim(), `${lang}: missing label for ${slug}`);
        if (slug.includes("-")) {
          assert.notStrictEqual(label, slug, `${lang}: status ${slug} must not render raw slug`);
          assert.ok(
            !visible.includes(`>${slug}<`),
            `${lang}: raw kebab-case slug "${slug}" must not appear in default agent row HTML`
          );
        }
        assert.ok(visible.includes(`>${label}<`), `${lang}: expected badge "${label}" for ${slug}`);
      }
    }
  });

  it("renders localized recovery banners for failing local-server, permission-bubble-policy, and theme-health checks across all 7 locales", () => {
    HOOKS.setState({
      checksLoading: false,
      techExpansionOverrides: new Map(),
      checkExpansionOverrides: new Map(),
    });

    const localServerFail = checkLocalServer({
      getRuntimeStatus: () => ({
        listening: false,
        startupFailure: { stage: "bind" },
        bindAttempts: [{ port: 23333, code: "EACCES" }],
      }),
    });
    const bubbleFail = checkPermissionBubblePolicy({ prefs: { permissionBubblesEnabled: false } });
    const themeFail = checkThemeHealth({
      themeId: "custom-theme",
      validateThemeShape: () => ({ ok: false, errors: ["missing idle.svg"] }),
    });
    const prefsFail = checkPrefsReadability({ readFailure: true });
    const feishuLegacy = checkFeishuApproval({
      config: { enabled: true },
      readiness: () => ({ ready: false, reason: "credential-provenance-unknown" }),
    });
    const sshIngressFail = checkRemoteSshIngress([{ ingressRejectedCount: 4 }]);
    const sshIsolation = checkRemoteSshIsolation({
      remoteSsh: {
        profiles: [{ id: "p1", runtimeMode: "profile-isolated", isolatedActive: false }],
      },
    });

    const result = {
      generatedAt: "2026-12-20T18:20:00.000Z",
      overall: { status: "critical", level: "critical", issueCount: 6 },
      checks: [
        localServerFail,
        bubbleFail,
        themeFail,
        prefsFail,
        feishuLegacy,
        sshIngressFail,
        sshIsolation,
      ],
    };

    for (const lang of SUPPORTED_LANGS) {
      const core = makeCore(STRINGS, lang);
      const esc = core.helpers.escapeHtml;
      const html = HOOKS.renderCheckList(core, result);
      const visible = stripHiddenTechBodies(html);

      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorHowToFix)),
        `${lang}: missing localized "How to fix" banner title`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorDetailLocalServerPortDenied)),
        `${lang}: missing localized local-server summary`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorHintLocalServerPortDenied)),
        `${lang}: missing localized local-server recovery banner`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorDetailPermissionBubblesDisabled)),
        `${lang}: missing localized permission-bubble summary`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorHintPermissionBubblesDisabled)),
        `${lang}: missing localized permission-bubble recovery banner`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorHintThemeInvalid)),
        `${lang}: missing localized theme-health recovery banner`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorHintPrefsReadFailure)),
        `${lang}: missing localized prefs-readability recovery banner`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorHintFeishuLegacyProvenance)),
        `${lang}: missing localized feishu-approval recovery banner`
      );
      assert.ok(
        visible.includes(esc(STRINGS[lang].doctorHintRemoteSshIngressRejected)),
        `${lang}: missing localized remote-ssh-ingress recovery banner`
      );
      // Raw bind attempts stay hidden inside Technical details by default
      assert.ok(
        !visible.includes("23333: EACCES"),
        `${lang}: raw bind attempt details should stay hidden inside Technical details`
      );
      assert.ok(
        html.includes("23333: EACCES"),
        `${lang}: raw bind attempt details should remain accessible in Technical details`
      );
    }
  });

  it("hides raw key=value debug tokens inside collapsed Technical details until expanded", () => {
    HOOKS.setState({
      checksLoading: false,
      techExpansionOverrides: new Map(),
      checkExpansionOverrides: new Map(),
    });

    const check = {
      id: "agent-integrations",
      status: "warning",
      level: "warning",
      details: [
        {
          agentId: "codex",
          agentName: "Codex CLI",
          status: "needs-review",
          level: "warning",
          detail: "Codex hooks are installed but need review in Codex /hooks before they can run",
          detailKey: "doctorAgentDetailCodexHooksNeedReview",
          hintKey: "doctorAgentHintCodexHooksReview",
          textHint: "Run /hooks in Codex CLI to review and activate Clawd hooks.",
          codexHookTrust: { key: "codex_hook_trust", value: "unknown", detail: "unreadable" },
        },
        {
          agentId: "kiro",
          agentName: "Kiro CLI",
          status: "broken-path",
          level: "warning",
          detail: "hook command failed validation: script-missing",
          detailKey: "doctorAgentSummaryBrokenPath",
          hookCommandIssue: "script-missing",
          kiroScan: {
            fullyValidFiles: ["clawd.json"],
            brokenFiles: ["bad.json"],
            noMarkerFiles: ["a.json", "b.json"],
          },
          opencodeEntryIssue: "directory-missing",
          opencodeEntry: "~/.config/opencode/plugin",
        },
      ],
    };

    const core = makeCore(STRINGS, "zh");
    const collapsedHtml = HOOKS.renderAgentRows(core, check);
    const visibleCollapsed = stripHiddenTechBodies(collapsedHtml);

    // Default collapsed view has zero key=value debug tokens
    assert.ok(!visibleCollapsed.includes("codex_hook_trust=unknown"));
    assert.ok(!visibleCollapsed.includes("no-marker=2"));
    assert.ok(!visibleCollapsed.includes("valid=clawd.json"));
    assert.ok(!visibleCollapsed.includes("plugin issue:"));
    assert.ok(visibleCollapsed.includes(STRINGS.zh.doctorTechnicalDetails));
    assert.ok(visibleCollapsed.includes(STRINGS.zh.doctorAgentHintCodexHooksReview));

    // Expanding reveals the raw debug tokens
    HOOKS.setState({
      techExpansionOverrides: new Map([
        ["agent-codex", true],
        ["agent-kiro", true],
      ]),
    });
    const expandedHtml = HOOKS.renderAgentRows(core, check);
    const visibleExpanded = stripHiddenTechBodies(expandedHtml);
    assert.ok(visibleExpanded.includes("codex_hook_trust=unknown"));
    assert.ok(visibleExpanded.includes("no-marker=2"));
    assert.ok(visibleExpanded.includes("valid=clawd.json"));
    assert.ok(visibleExpanded.includes("plugin issue: directory-missing"));
  });

  it("falls back gracefully to check.detail and check.textHint when structured keys are absent or unknown", () => {
    HOOKS.setState({
      checksLoading: false,
      techExpansionOverrides: new Map(),
      checkExpansionOverrides: new Map(),
    });
    const core = makeCore(STRINGS, "es");
    const customResult = {
      generatedAt: "2026-12-20T18:20:00.000Z",
      overall: { status: "warning", level: "warning", issueCount: 1 },
      checks: [
        {
          id: "custom-check-missing-keys",
          status: "warning",
          level: "warning",
          detail: "Custom fallback detail text",
          textHint: "Custom fallback recovery hint",
        },
        {
          id: "custom-check-unknown-keys",
          status: "warning",
          level: "warning",
          detail: "Fallback for unknown key",
          detailKey: "doctorNonExistentDetailKey",
          textHint: "Fallback hint for unknown key",
          hintKey: "doctorNonExistentHintKey",
        },
      ],
    };

    const html = HOOKS.renderCheckList(core, customResult);
    assert.ok(html.includes("Custom fallback detail text"));
    assert.ok(html.includes("Custom fallback recovery hint"));
    assert.ok(html.includes("Fallback for unknown key"));
    assert.ok(html.includes("Fallback hint for unknown key"));
    assert.ok(html.includes(STRINGS.es.doctorHowToFix));
  });

  it("redacts sensitive values inside detailParams and hintParams and keeps copied diagnostic reports redacted", () => {
    const raw = {
      generatedAt: "2026-12-20T18:20:00.000Z",
      overall: { status: "critical", level: "critical", issueCount: 1 },
      checks: [
        {
          id: "local-server",
          status: "fail",
          level: "critical",
          detail:
            "Local server closed: runtime publication failed (/Users/alice/.clawd/runtime.json)",
          detailKey: "doctorDetailLocalServerRuntimeFailed",
          detailParams: {
            path: "/Users/alice/.clawd/runtime.json",
            token: "Bearer super-secret-token",
            ip: "10.0.0.42",
          },
          textHint: "Check /Users/alice/.clawd/ permissions for D:/clawd-app/hooks",
          hintKey: "doctorHintLocalServerPermissions",
          hintParams: {
            appPath: "D:/clawd-app/hooks/clawd-hook.js",
            apiKey: "sk-abcdefghijklmnopqrstuvwxyz",
          },
        },
      ],
    };

    const redacted = redactDoctorResult(raw, {
      homeDir: "/Users/alice",
      appRoot: "D:/clawd-app",
    });
    const serialized = JSON.stringify(redacted);
    assert.ok(!serialized.includes("/Users/alice"));
    assert.ok(!serialized.includes("super-secret-token"));
    assert.ok(!serialized.includes("10.0.0.42"));
    assert.ok(!serialized.includes("D:/clawd-app"));
    assert.ok(!serialized.includes("sk-abcdefghijklmnopqrstuvwxyz"));
    assert.ok(serialized.includes("~/.clawd/runtime.json"));
    assert.ok(serialized.includes("[APP]/hooks/clawd-hook.js"));
    assert.ok(serialized.includes("[IP]"));
    assert.ok(serialized.includes("[REDACTED]"));

    const report = formatDiagnosticReport(raw, {
      version: "1.8.0",
      platform: "darwin",
      release: "24.0.0",
      locale: "zh",
      homeDir: "/Users/alice",
      appRoot: "D:/clawd-app",
    });
    assert.ok(!report.includes("/Users/alice"));
    assert.ok(report.includes("~/.clawd/runtime.json"));
    assert.match(report, /# Clawd Diagnostic Report/);
  });

  it("removes hardcoded Chinese copy from agent-integrations.js", () => {
    const src = fs.readFileSync(
      path.join(ROOT, "src", "doctor-detectors", "agent-integrations.js"),
      "utf8"
    );
    assert.ok(!src.includes("Kiro IDE 的确认提醒已关闭"));
  });
});
