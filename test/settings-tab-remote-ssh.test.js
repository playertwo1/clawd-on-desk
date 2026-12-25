"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const { SUPPORTED_LANGS } = require("../src/i18n");

// ── settings-tab-remote-ssh.js script integrity ──

test("settings-tab-remote-ssh.js loads in a sandbox via the same IIFE pattern as siblings", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8");
  // IIFE registration check — must call ClawdSettingsTabRemoteSsh = { init }.
  assert.match(code, /root\.ClawdSettingsTabRemoteSsh\s*=\s*\{\s*init\s*\}/);
  // Must register itself in core.tabs["remote-ssh"].
  assert.match(code, /core\.tabs\["remote-ssh"\]\s*=\s*\{\s*render\s*\}/);
});

test("settings-tab-remote-ssh.js is registered in settings.html before settings-renderer.js", () => {
  const html = fs.readFileSync(path.join(SRC_DIR, "settings.html"), "utf8");
  const tabIdx = html.indexOf("settings-tab-remote-ssh.js");
  const rendererIdx = html.indexOf("settings-renderer.js");
  assert.ok(tabIdx > 0, "settings-tab-remote-ssh.js must appear in settings.html");
  assert.ok(
    rendererIdx > tabIdx,
    "settings-renderer.js must come after settings-tab-remote-ssh.js"
  );
});

test("settings-renderer.js SIDEBAR_TABS includes remote-ssh entry", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-renderer.js"), "utf8");
  assert.match(code, /id:\s*"remote-ssh"/);
  assert.match(code, /labelKey:\s*"sidebarRemoteSsh"/);
});

// ── i18n: all language packs include the new keys ──

test("settings-i18n.js: all language packs include remote-ssh keys", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8");
  const REQUIRED_KEYS = [
    "sidebarRemoteSsh",
    "remoteSshTitle",
    "remoteSshSubtitle",
    "remoteSshAddProfile",
    "remoteSshConnect",
    "remoteSshDisconnect",
    "remoteSshAuthenticate",
    "remoteSshOpenTerminal",
    "remoteSshDeploy",
    "remoteSshCopyDiagnostics",
    "remoteSshDiagnosticsCopied",
    "remoteSshDiagnosticsCopyFailed",
    "remoteSshErrStdioPortInUse",
    "remoteSshIngressLabel",
    "remoteSshIngressCounts",
    "remoteSshFieldHost",
    "remoteSshFieldRemoteForwardPort",
    "remoteSshFieldRemoteForwardPortHint",
    "remoteSshFieldTransportMode",
    "remoteSshTransportModeAuto",
    "remoteSshTransportModeSerialized",
    "remoteSshTransportModeHint",
    "remoteSshTransportModeDisconnectHint",
    "remoteSshStatus_idle",
    "remoteSshStatus_connecting",
    "remoteSshStatus_connected",
    "remoteSshStatus_failed",
    "remoteSshStep_install-copilot",
    "remoteSshStep_hermes-files",
    "remoteSshStep_install-hermes",
    "remoteSshErrForwardRetrying",
    "remoteSshErrForwardFailed",
    "remoteSshErrSecureIdentityMissing",
    "remoteSshErrDeploymentRequired",
    "remoteSshErrIsolatedInactive",
    "remoteSshForceRevokeOld",
    "remoteSshForceRevokeAll",
    "remoteSshForceRevokeSecondConfirm",
  ];
  // Each key should appear at least once per language pack.
  for (const key of REQUIRED_KEYS) {
    const matches = code.match(new RegExp(`\\b${key}\\b`, "g")) || [];
    assert.ok(
      matches.length >= SUPPORTED_LANGS.length,
      `key ${key} should appear ≥${SUPPORTED_LANGS.length} times (${SUPPORTED_LANGS.length} langs); found ${matches.length}`
    );
  }
});

// ── i18n strings sanity: every lang block defines sidebarRemoteSsh ──

test("settings-i18n.js: sidebarRemoteSsh defined in every supported language", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8");
  const matches = code.match(/sidebarRemoteSsh:\s*"[^"]+"/g) || [];
  assert.equal(
    matches.length,
    SUPPORTED_LANGS.length,
    `expected ${SUPPORTED_LANGS.length} sidebarRemoteSsh defs; got ${matches.length}`
  );
  const context = {};
  context.globalThis = context;
  vm.runInNewContext(code, context, { filename: "settings-i18n.js" });
  const strings = context.ClawdSettingsI18n.STRINGS;
  for (const lang of SUPPORTED_LANGS) {
    assert.equal(
      typeof strings[lang].sidebarRemoteSsh,
      "string",
      `${lang} should define sidebarRemoteSsh`
    );
    assert.ok(
      strings[lang].sidebarRemoteSsh.trim(),
      `${lang} sidebarRemoteSsh should be non-empty`
    );
    if (lang !== "en") {
      assert.notEqual(
        strings[lang].sidebarRemoteSsh,
        strings.en.sidebarRemoteSsh,
        `${lang} should not fall back to English`
      );
    }
  }
});

// ── Smoke: the tab module exports a render that doesn't blow up at top-level eval ──

// ── CSS class wiring ──
//
// Earlier code used .btn / .btn-primary / .btn-danger which don't exist in
// settings.css. This regression-checks both directions: the tab JS only uses
// classes that settings.css actually defines, and settings.css contains
// dedicated rules for the layout classes the tab introduces.

test("settings-tab-remote-ssh.js uses only CSS classes that exist in settings.css", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8");
  // Tokenize all `className = "..."` literals into the actual class names.
  const usedClasses = new Set();
  const re = /className\s*=\s*["']([^"']+)["']/g;
  for (const m of code.matchAll(re)) {
    for (const tok of m[1].split(/\s+/)) {
      if (tok) usedClasses.add(tok);
    }
  }
  // The fictitious classes from the original commit must NOT appear.
  const FORBIDDEN = ["btn", "btn-primary", "btn-danger"];
  for (const bad of FORBIDDEN) {
    assert.equal(
      usedClasses.has(bad),
      false,
      `Remote SSH tab must not use bare .${bad} (does not exist in settings.css)`
    );
  }
  // Every shared class (not remote-ssh-* — those are scoped to this tab and
  // checked in the next test) must have a definition in settings.css.
  const css = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");
  for (const cls of usedClasses) {
    if (cls.startsWith("remote-ssh-")) continue;
    assert.match(
      css,
      new RegExp(`\\.${cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`),
      `settings.css must define .${cls} (used by Remote SSH tab)`
    );
  }
});

test("settings.css defines remote-ssh-* layout rules used by the tab", () => {
  const css = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");
  const required = [
    "remote-ssh-section-header",
    "remote-ssh-empty",
    "remote-ssh-card",
    "remote-ssh-card-meta",
    "remote-ssh-card-label",
    "remote-ssh-card-host",
    "remote-ssh-card-actions",
    "remote-ssh-status-row",
    "remote-ssh-status-message",
    "remote-ssh-status-badge",
    "remote-ssh-status-idle",
    "remote-ssh-status-connecting",
    "remote-ssh-status-connected",
    "remote-ssh-status-failed",
    "remote-ssh-actions",
    "remote-ssh-btn-danger",
    "remote-ssh-progress-log",
    "remote-ssh-progress-line",
    "remote-ssh-edit",
    "remote-ssh-field",
    "remote-ssh-field-label",
    "remote-ssh-field-hint",
    "remote-ssh-port-select",
    "remote-ssh-option-cards",
    "remote-ssh-option-card",
    "remote-ssh-option-card-text",
    "remote-ssh-option-card-label",
    "remote-ssh-option-card-desc",
    "remote-ssh-option-card-switch",
    "remote-ssh-form-actions",
    "remote-ssh-hooks-row",
    "remote-ssh-hooks-label",
    "remote-ssh-hooks-value",
    "remote-ssh-hooks-never",
    "remote-ssh-hooks-deployed",
    "remote-ssh-deploy-warn",
  ];
  for (const cls of required) {
    assert.match(css, new RegExp(`\\.${cls}\\b`), `settings.css must define .${cls}`);
  }
});

test("settings-tab-remote-ssh.js translates runtime status hints before raw messages", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8");
  assert.match(code, /function\s+statusMessageText\s*\(\s*status\s*\)/);
  assert.match(code, /status\.hint/);
  assert.match(code, /translated\s*!==\s*status\.hint/);
  assert.match(code, /msg\.title\s*=\s*status\.message/);
});

test("settings-tab-remote-ssh.js blocks unstamped Connect and handles the IPC deployment gate", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8");
  assert.match(code, /function\s+hasDeploymentStamp\s*\(\s*profile\s*\)/);
  assert.match(code, /profile\.lastDeployedAt/);
  assert.match(code, /const\s+deploymentReady\s*=\s*hasDeploymentStamp\(profile\)/);
  assert.match(
    code,
    /disabled:\s*!disconnectAvailable\s*&&\s*\(!deploymentReady\s*\|\|\s*transportOperationActive\)/
  );
  assert.match(code, /result\.reason\s*===\s*"deployment_required"/);
  assert.match(code, /result\.hint\s*\|\|\s*"remoteSshErrDeploymentRequired"/);
  const readinessBody = code.match(
    /function\s+hasDeploymentStamp\s*\([^)]*\)\s*\{([\s\S]*?)\n\s*\}/
  );
  assert.ok(readinessBody);
  assert.doesNotMatch(
    readinessBody[1],
    /nonce|identity|remoteHome/i,
    "renderer pre-gate must use only the non-sensitive deployment stamp"
  );
});

test("settings-tab-remote-ssh.js keeps Disconnect available while a managed operation intends to reconnect", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8");
  assert.match(code, /transportOperationActive/);
  assert.match(code, /status\.transportDesiredConnected\s*===\s*true/);
  assert.match(code, /transportOperationActive\s*&&\s*status\.transportDesiredConnected/);
  assert.match(code, /requestProfileDisconnect\(profile\.id\)/);
  assert.match(
    code,
    /disabled:\s*!disconnectAvailable\s*&&\s*\(!deploymentReady\s*\|\|\s*transportOperationActive\)/
  );
  assert.match(
    code,
    /else if \(transportOperationActive\)[\s\S]*connectBtn\.title\s*=\s*statusMessageText\(status\)/
  );
});

test("settings-i18n.js distinguishes recovery, final port failure, and deployment identity in English and Chinese", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8");
  assert.match(code, /remoteSshErrForwardRetrying:\s*"The previous tunnel may still be releasing/);
  assert.match(
    code,
    /remoteSshErrForwardFailed:\s*"Remote port unavailable\.[^"]*Deploy \/ Repair Hooks/
  );
  assert.match(
    code,
    /remoteSshErrSecureIdentityMissing:\s*"Clawd's secure Remote SSH deployment identity[^"]*not SSH key authentication/
  );
  assert.match(
    code,
    /remoteSshErrDeploymentRequired:\s*"This target is not ready to connect\.[^"]*Deploy \/ Repair Hooks/
  );
  assert.match(code, /remoteSshErrForwardRetrying:\s*"上一个隧道可能仍在释放远端端口/);
  assert.match(
    code,
    /remoteSshErrSecureIdentityMissing:\s*"Clawd 的安全 Remote SSH 部署身份[^"]*不是 SSH 私钥认证失败/
  );
});

test("settings-tab-remote-ssh.js exposes force revoke only through the dedicated IPC with checkbox-gated modal confirmation", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8");
  assert.match(code, /window\.remoteSsh\.forceRevoke\(profile\.id,\s*mode,\s*true\)/);
  assert.match(code, /helpers\.showSettingsConfirmModal\(\{/);
  assert.match(code, /checkboxLabel:\s*t\("remoteSshForceRevokeSecondConfirm"\)/);
  assert.match(code, /requireCheckbox:\s*true/);
  assert.doesNotMatch(code, /\b(?:window\.)?confirm\s*\(/);
  assert.doesNotMatch(code, /callCommand\("remoteSsh\.forceRevoke"/);
});

test("settings-i18n.js: codexHookReviewReminder defined in every supported language (B2 followup)", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8");
  const matches = code.match(/codexHookReviewReminder:\s*"[^"]+"/g) || [];
  assert.equal(
    matches.length,
    SUPPORTED_LANGS.length,
    `expected ${SUPPORTED_LANGS.length} codexHookReviewReminder defs; got ${matches.length}`
  );
  // Translations must differ — guards against copy-paste leaving English in 3 slots.
  const values = matches.map((m) => m.match(/"([^"]+)"/)[1]);
  assert.equal(
    new Set(values).size,
    SUPPORTED_LANGS.length,
    `expected ${SUPPORTED_LANGS.length} distinct translations; got ${[...new Set(values)]}`
  );
});

test("settings-i18n.js: hooks deploy status keys present in every supported language", () => {
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8");
  const REQUIRED_KEYS = [
    "remoteSshHooksLabel",
    "remoteSshHooksNever",
    "remoteSshHooksDeployedJustNow",
    "remoteSshHooksDeployedAgoMin",
    "remoteSshHooksDeployedAgoHr",
    "remoteSshHooksDeployedAgoDay",
    "remoteSshConnectWarnNoDeploy",
  ];
  for (const key of REQUIRED_KEYS) {
    const matches = code.match(new RegExp(`\\b${key}\\b`, "g")) || [];
    assert.ok(
      matches.length >= SUPPORTED_LANGS.length,
      `key ${key} should appear ≥${SUPPORTED_LANGS.length} times (one per lang); found ${matches.length}`
    );
  }
});

test("settings-tab-remote-ssh.js can be evaluated without DOM (no top-level DOM access)", () => {
  // Provide a minimal fake globalThis stand-in. The module only uses globalThis
  // to register `ClawdSettingsTabRemoteSsh`; render() is what actually touches
  // the DOM, and we don't call it here.
  const code = fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8");
  const sandbox = { globalThis: undefined };
  sandbox.globalThis = sandbox;
  // eslint-disable-next-line no-new-func
  const fn = new Function("globalThis", "crypto", "window", code);
  fn(sandbox.globalThis, undefined, undefined);
  assert.ok(sandbox.globalThis.ClawdSettingsTabRemoteSsh, "tab module must register on globalThis");
  assert.equal(typeof sandbox.globalThis.ClawdSettingsTabRemoteSsh.init, "function");
});

function settingsStrings() {
  const context = {};
  vm.runInNewContext(fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8"), context);
  return context.ClawdSettingsI18n.STRINGS;
}

test("issue #1316: every platform mismatch hint names the exact emergency reset button", () => {
  for (const [locale, strings] of Object.entries(settingsStrings())) {
    assert.ok(
      strings.remoteSshErrIdentityTxnPlatformMismatch.includes(strings.remoteSshForceRevokeAll),
      locale
    );
  }
});

function remoteSshTabHarness(profile, deployResult, listStatusesResult, extra = {}) {
  class Element {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.events = new Map();
      this.className = "";
      this.classList = {
        add: (name) => {
          this.className += " " + name;
        },
      };
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    addEventListener(type, listener) {
      this.events.set(type, listener);
    }
    click() {
      return this.events.get("click")?.({ stopPropagation() {} });
    }
  }
  const document = { createElement: (tag) => new Element(tag) };
  const strings = settingsStrings()[extra.lang || "en"],
    toasts = [];
  const clipboardWrites = [];
  const selectors = [],
    commands = [],
    confirmCalls = [],
    renderCalls = [];
  let statusListener;
  let progressListener;
  const deployFn = typeof deployResult === "function" ? deployResult : async () => deployResult;
  const context = {
    document,
    navigator: {
      clipboard: {
        writeText: async (value) => {
          clipboardWrites.push(value);
        },
      },
    },
    window: {
      settingsAPI: {
        command: async (action, payload) => {
          commands.push({ action, payload });
          return { status: "ok" };
        },
        ...(extra.settingsAPI || {}),
      },
      remoteSsh: {
        deploy: deployFn,
        ...(listStatusesResult
          ? {
              listStatuses: async () =>
                typeof listStatusesResult === "function"
                  ? listStatusesResult()
                  : listStatusesResult,
            }
          : {}),
        onStatusChanged: (listener) => {
          statusListener = listener;
        },
        onProgress: (listener) => {
          progressListener = listener;
        },
        ...(extra.remoteSsh || {}),
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8"),
    context
  );
  const core = {
    state: { snapshot: { remoteSsh: { profiles: [profile] } }, activeTab: "remote-ssh" },
    tabs: {},
    helpers: {
      t: (key) => strings[key] || key,
      buildButton: (options) =>
        Object.assign(new Element("button"), options, { textContent: strings[options.labelKey] }),
      setButtonState() {},
      buildTextInput: (options) => Object.assign(new Element("input"), options),
      buildSwitch: () => ({ setState() {} }),
      buildSettingsSelect: (options) => {
        const entry = { ...options, disabled: options.disabled === true };
        selectors.push(entry);
        return {
          element: new Element("select"),
          setDisabled(next) {
            entry.disabled = next === true;
          },
        };
      },
      showSettingsConfirmModal: async (options) => {
        confirmCalls.push(options);
        if (typeof extra.onConfirm === "function")
          return extra.onConfirm(options, confirmCalls.length);
        const danger = (options.actions || []).find((action) => action.tone === "danger");
        return danger ? danger.id : null;
      },
    },
    ops: {
      requestRender(opts) {
        renderCalls.push(opts || {});
      },
      showToast: (message) => toasts.push(message),
    },
  };
  context.ClawdSettingsTabRemoteSsh.init(core);
  const render = () => {
    const parent = new Element("main");
    core.tabs["remote-ssh"].render(parent);
    return parent;
  };
  const find = (node, predicate) =>
    predicate(node) ? node : node.children.map((child) => find(child, predicate)).find(Boolean);
  find(render(), (element) => element.className.split(" ").includes("remote-ssh-card")).click();
  return {
    render,
    find,
    toasts,
    strings,
    clipboardWrites,
    selectors,
    commands,
    confirmCalls,
    renderCalls,
    pushStatus: (status) => statusListener(status),
    pushProgress: (event) => progressListener(event),
  };
}

for (const [name, bindingSecurity, shown] of [
  ["no identity yet (null)", null, false],
  ["a weak backend", { strongStorage: false, storageBackend: "plaintext" }, true],
  ["a strong backend", { strongStorage: true, storageBackend: "kwallet6" }, false],
]) {
  test(`Remote SSH weak-binding warning follows list-statuses: ${name}`, async () => {
    const h = remoteSshTabHarness({ id: "p1", label: "Remote", host: "remote" }, undefined, {
      status: "ok",
      statuses: [],
      profileIsolationAvailable: false,
      bindingSecurity,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const warning = h.find(h.render(), (element) =>
      element.className.split(" ").includes("remote-ssh-warning")
    );
    assert.equal(!!warning, shown);
    if (shown) assert.match(warning.textContent, /plaintext/);
  });
}

for (const [name, deployResult] of [
  ["plain success", { status: "ok" }],
  // The stamp skipped on drift, but the identity transaction committed, so
  // list-statuses now answers; the page must not wait for the next window.
  ["target drift", { status: "ok", warning: "target_drift", driftedField: "host" }],
])
  test(`Remote SSH re-reads binding security after a successful deploy: ${name}`, async () => {
    // Before the first deploy list-statuses reports null; the deploy creates the
    // (here plaintext) identity, and the open page should show the warning
    // without waiting for the next Settings window.
    let deployed = false;
    let listCalls = 0;
    const h = remoteSshTabHarness(
      { id: "p1", label: "Remote", host: "remote" },
      deployResult,
      () => {
        listCalls += 1;
        return {
          status: "ok",
          statuses: [],
          profileIsolationAvailable: false,
          bindingSecurity: deployed ? { strongStorage: false, storageBackend: "plaintext" } : null,
        };
      }
    );
    await new Promise((resolve) => setImmediate(resolve));
    const hasWarning = () =>
      !!h.find(h.render(), (element) =>
        element.className.split(" ").includes("remote-ssh-warning")
      );
    assert.equal(hasWarning(), false);
    deployed = true;
    h.find(h.render(), (element) => element.labelKey === "remoteSshDeploy").click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(listCalls, 2);
    assert.equal(hasWarning(), true);
  });

test("Remote SSH keeps the post-deploy binding warning when the initial list-statuses reply arrives late", async () => {
  const initial = Promise.withResolvers();
  const response = {
    status: "ok",
    statuses: [],
    profileIsolationAvailable: false,
    bindingSecurity: null,
  };
  let listCalls = 0;
  const h = remoteSshTabHarness(
    { id: "p1", label: "Remote", host: "remote" },
    { status: "ok" },
    () => {
      listCalls += 1;
      return listCalls === 1
        ? initial.promise
        : {
            ...response,
            bindingSecurity: { strongStorage: false, storageBackend: "plaintext" },
          };
    }
  );
  const warning = () =>
    h.find(h.render(), (element) => element.className.split(" ").includes("remote-ssh-warning"));
  assert.equal(listCalls, 1);
  assert.equal(warning(), undefined);

  h.find(h.render(), (element) => element.labelKey === "remoteSshDeploy").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listCalls, 2);
  assert.match(warning()?.textContent ?? "", /plaintext/);

  initial.resolve(response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(warning()?.textContent ?? "", /plaintext/);
});

for (const step of ["check-node", "layout", "made-up-step"]) {
  test(`remote ssh deploy log: renders the label or raw name for ${step}`, () => {
    const h = remoteSshTabHarness({ id: "p1", label: "Remote", host: "remote" });
    h.pushProgress({ profileId: "p1", step, status: "start" });
    const line = h.find(h.render(), (element) =>
      element.className.includes("remote-ssh-progress-line")
    );
    const expected = step === "made-up-step" ? step : h.strings[`remoteSshStep_${step}`];
    assert.equal(line.textContent, `[start] ${expected}`);
    assert.doesNotMatch(line.textContent, /remoteSshStep_/);
  });
}

test("Remote SSH copies a redacted diagnostic report with service checks", async () => {
  const profile = {
    id: "p1",
    label: "Remote",
    host: "remote.example.test",
    remoteForwardPort: 23333,
    tunnelMode: "stdio",
    lastDeployedAt: 1_700_000_000_000,
    routingNonce: "a".repeat(32),
    identityFile: "/secret/id_ed25519",
  };
  const h = remoteSshTabHarness(profile);
  h.pushStatus({
    profileId: profile.id,
    status: "connected",
    tunnelMode: "stdio",
    ingressPort: 31234,
    ingressAcceptedCount: 2,
    ingressRejectedCount: 1,
  });
  h.pushProgress({
    profileId: profile.id,
    step: "check-node",
    status: "fail",
    message: "Gateway rejected the remote command",
    helpHint: "remoteSshGatewayHelp",
  });
  h.pushProgress({
    profileId: profile.id,
    step: "check-node",
    status: "fail",
    message: "Remote Node.js not found",
    hint: "remoteSshProbeNodeMissing",
  });
  const button = h.find(h.render(), (element) => element.labelKey === "remoteSshCopyDiagnostics");
  assert.ok(button);
  await button.click();
  assert.equal(h.clipboardWrites.length, 1);
  const report = h.clipboardWrites[0];
  assert.match(report, /remoteBridgePort: 23333/);
  assert.match(report, /tunnelMode: stdio/);
  assert.match(report, /ingressAcceptedCount: 2/);
  assert.match(report, /ingressRejectedCount: 1/);
  assert.match(report, /\[r\]emote-ssh-stdio-bridge\.js/);
  assert.match(report, /remote-last-error\.log/);
  assert.ok(
    report.includes("Gateway rejected the remote command " + h.strings.remoteSshGatewayHelp)
  );
  assert.ok(report.includes(h.strings.remoteSshProbeNodeMissing));
  assert.doesNotMatch(report, /routingNonce|id_ed25519/);
});

test("issue #1316: a platform mismatch with an uncommitted transaction shows the emergency reset button", () => {
  const profile = { id: "p1", label: "Remote", host: "remote", identityTxn: { phase: "rotating" } };
  const h = remoteSshTabHarness(profile);
  h.pushStatus({
    profileId: profile.id,
    status: "failed",
    reason: "identity_txn_platform_mismatch",
    hint: "remoteSshErrIdentityTxnPlatformMismatch",
  });
  const button = h.find(h.render(), (element) => element.labelKey === "remoteSshForceRevokeAll");
  assert.ok(button);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, h.strings.remoteSshForceRevokeAll);
  profile.identityTxn.phase = "committed";
  assert.equal(
    h.find(h.render(), (element) => element.labelKey === "remoteSshForceRevokeAll"),
    undefined
  );
});

for (const [platform, installed] of [
  ["win32", false],
  ["posix", true],
  ["posix", false],
]) {
  test(`issue #1316: ${platform} success toast follows actual Codex installation ${installed}`, async () => {
    const h = remoteSshTabHarness(
      { id: "p1", label: "Remote", host: "remote", remotePlatform: platform },
      { status: "ok", codexHooksInstalled: installed }
    );
    h.find(h.render(), (element) => element.labelKey === "remoteSshDeploy").click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.toasts.length, 1);
    assert.equal(
      h.toasts[0],
      h.strings.remoteSshDeploySuccess + (installed ? " " + h.strings.codexHookReviewReminder : "")
    );
  });
}

for (const [name, result, noticeKeys] of [
  [
    "installed connection and restart",
    { dshBridgeInstalled: true, dshRestartRequired: true },
    ["remoteSshDshBridgeInstalledRestartRequired"],
  ],
  [
    "installed connection without restart",
    { dshBridgeInstalled: true, dshRestartRequired: false },
    ["remoteSshDshBridgeInstalled"],
  ],
  ["skipped DSH", { dshBridgeInstalled: false, dshRestartRequired: false }, []],
  [
    "restart without an installation flag",
    { dshRestartRequired: true },
    ["remoteSshDshRestartRequired"],
  ],
  [
    "Codex review alongside DSH restart",
    { codexHooksInstalled: true, dshBridgeInstalled: true, dshRestartRequired: true },
    ["codexHookReviewReminder", "remoteSshDshBridgeInstalledRestartRequired"],
  ],
  [
    "incomplete DSH discovery",
    {
      dshDiscoveryWarning: {
        reason: "dsh_discovery_incomplete",
        hint: "remoteSshWarnDshDiscoveryIncomplete",
      },
    },
    ["remoteSshWarnDshDiscoveryIncomplete"],
  ],
  ["unrelated warning", { dshDiscoveryWarning: { hint: "unrelated-warning" } }, []],
]) {
  test(`DSH remote: deployment toast reflects ${name}`, async () => {
    const h = remoteSshTabHarness(
      { id: "p1", label: "Remote", host: "remote", remotePlatform: "win32" },
      { status: "ok", ...result }
    );
    h.find(h.render(), (element) => element.labelKey === "remoteSshDeploy").click();
    await new Promise((resolve) => setImmediate(resolve));
    const expected = [h.strings.remoteSshDeploySuccess, ...noticeKeys.map((key) => h.strings[key])];
    assert.deepEqual(h.toasts, [expected.join(" ")]);
  });
}

test("PR #1366 follow-up: transport picker decodes persisted fields and updates its hint before saving", async () => {
  for (const [tunnelMode, sshTransportMode, expected] of [
    ["stdio", "auto", "stdio"],
    ["reverse", "serialized", "serialized"],
    ["reverse", "auto", "auto"],
  ]) {
    const harness = remoteSshTabHarness({
      id: "p1",
      label: "Pi",
      host: "user@pi",
      remoteForwardPort: 23333,
      tunnelMode,
      sshTransportMode,
    });
    harness.find(harness.render(), (el) => el.labelKey === "remoteSshEdit").click();
    const form = harness.render();
    const picker = harness.selectors.find((selector) =>
      selector.options.some((option) => option.value === "stdio")
    );
    assert.equal(picker.value, expected);
    picker.onChange("stdio");
    assert.ok(
      harness.find(
        form,
        (el) => el.textContent === harness.strings.remoteSshTransportModeGatewayHint
      )
    );
    picker.onChange("auto");
    assert.ok(
      harness.find(form, (el) => el.textContent === harness.strings.remoteSshTransportModeHint)
    );
    picker.onChange("stdio");
    harness.find(form, (el) => el.labelKey === "remoteSshSave").click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.commands.length, 1);
    assert.equal(harness.commands[0].payload.tunnelMode, "stdio");
    assert.equal(harness.commands[0].payload.sshTransportMode, "auto");
    assert.equal("_transportChoice" in harness.commands[0].payload, false);
  }
  for (const strings of Object.values(settingsStrings())) {
    for (const key of [
      "remoteSshTransportModeGateway",
      "remoteSshTransportModeGatewayHint",
      "remoteSshGatewayHelp",
    ])
      assert.ok(strings[key], key);
    assert.equal(strings.remoteSshDeployStdioSelected, undefined);
    assert.equal(strings["remoteSshStep_transport-mode"], undefined);
  }
});

test("PR #1366 follow-up: leaving jump host mode prompts redeployment and busy profiles disable the picker", async () => {
  const profile = {
    id: "p1",
    label: "Pi",
    host: "user@pi",
    remoteForwardPort: 23333,
    tunnelMode: "stdio",
  };
  const harness = remoteSshTabHarness(profile);
  harness.find(harness.render(), (el) => el.labelKey === "remoteSshEdit").click();
  const form = harness.render();
  const picker = harness.selectors.find((selector) =>
    selector.options.some((option) => option.value === "stdio")
  );
  picker.onChange("auto");
  harness.find(form, (el) => el.labelKey === "remoteSshSave").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.commands[0].payload.tunnelMode, "reverse");
  assert.ok(
    harness.toasts.some((message) =>
      message.includes(harness.strings.remoteSshTransportModeRedeploy)
    )
  );
  const busy = remoteSshTabHarness(profile);
  busy.pushStatus({ profileId: "p1", status: "connected" });
  busy.find(busy.render(), (el) => el.labelKey === "remoteSshEdit").click();
  busy.render();
  assert.equal(
    busy.selectors.find((selector) => selector.options.some((option) => option.value === "stdio"))
      .disabled,
    true
  );
});

test("PR #1366 follow-up: all locales append gateway guidance after the original forward port advice", () => {
  const originalPortAdvice = {
    en: "Remote port unavailable. Try again later. If you change the Remote Forward Port (23333-23337), run Deploy / Repair Hooks before connecting.",
    zh: "远端端口不可用，请稍后重试。若要更换远端转发端口（23333-23337），请先执行 Deploy / Repair Hooks，再连接。",
    "zh-TW":
      "遠端連接埠無法使用，請稍後再試。若要更換遠端轉送連接埠（23333-23337），請先執行 Deploy / Repair Hooks，再連線。",
    ko: "원격 포트를 사용할 수 없습니다. 잠시 후 다시 시도하세요. 원격 포워드 포트(23333-23337)를 변경했다면 연결 전에 Deploy / Repair Hooks를 실행하세요.",
    ja: "リモートポートを使用できません。しばらくしてから再試行してください。リモートフォワードポート (23333-23337) を変更した場合は、接続前に Deploy / Repair Hooks を実行してください。",
    "pt-BR":
      "Porta remota indisponível. Tente mais tarde. Se você mudar a porta de encaminhamento remoto (23333-23337), rode Instalar / reparar hooks antes de conectar.",
    es: "El puerto remoto no está disponible. Inténtalo de nuevo más tarde. Si cambias el puerto de reenvío remoto (23333-23337), ejecuta Desplegar / Reparar hooks antes de conectarte.",
  };
  for (const [locale, strings] of Object.entries(settingsStrings())) {
    const visibleHint = strings.remoteSshErrForwardFailed;
    assert.ok(visibleHint.startsWith(originalPortAdvice[locale]), locale);
    assert.ok(visibleHint.endsWith(strings.remoteSshGatewayHelp), locale);
    assert.ok(visibleHint.length > originalPortAdvice[locale].length, locale);
  }
});

test("PR #1366 follow-up: deployment toast and progress append gateway help without hiding the error", async () => {
  const cases = [
    { message: "Remote Node.js not found (ssh exited 127)" },
    { message: "Gateway rejected the remote command", helpHint: "remoteSshGatewayHelp" },
    { message: "Raw discovery error", hint: "remoteSshProbeNodeMissing" },
  ];
  for (const failure of cases) {
    const h = remoteSshTabHarness(
      { id: "p1", label: "Remote", host: "remote" },
      { status: "error", ...failure }
    );
    h.find(h.render(), (element) => element.labelKey === "remoteSshDeploy").click();
    await new Promise((resolve) => setImmediate(resolve));
    const original = failure.hint ? h.strings[failure.hint] : failure.message;
    const expected = original + (failure.helpHint ? " " + h.strings[failure.helpHint] : "");
    assert.deepEqual(h.toasts, [expected]);
    h.pushProgress({ profileId: "p1", step: "check-node", status: "fail", ...failure });
    const line = h.find(h.render(), (element) =>
      element.className.includes("remote-ssh-progress-line")
    );
    assert.ok(line.textContent.endsWith(expected), line.textContent);
  }
});

test("PR #1366 follow-up: gateway translations name the visible actions and use consistent terminology", () => {
  for (const [locale, strings] of Object.entries(settingsStrings())) {
    for (const key of [
      "remoteSshTransportModeGatewayHint",
      "remoteSshGatewayHelp",
      "remoteSshTransportModeRedeploy",
      "remoteSshErrStdioBridgeUnavailable",
      "remoteSshErrStdioPortInUse",
    ]) {
      assert.ok(strings[key].includes(strings.remoteSshDeploy), `${locale}: ${key}`);
    }
    assert.ok(
      strings.remoteSshFieldRemoteForwardPortHint
        .toLowerCase()
        .includes(strings.remoteSshTransportModeGateway.toLowerCase()),
      locale
    );
    if (locale === "ja") {
      for (const key of ["remoteSshTransportModeGatewayHint", "remoteSshTransportModeRedeploy"]) {
        assert.ok(strings[key].includes("に " + strings.remoteSshDeploy), key);
      }
    }
    const unsupported = strings.remoteSshErrGatewayUnsupported;
    assert.ok(unsupported, locale);
    assert.ok(unsupported.includes("Codespaces"), locale);
    assert.ok(unsupported.includes("Windows"), locale);
    assert.ok(unsupported.includes(strings.remoteSshTransportModeAuto), locale);
    for (const key of [
      "remoteSshErrGatewayUnsupported",
      "remoteSshErrStdioBridgeUnavailable",
      "remoteSshErrStdioPortInUse",
      "remoteSshFieldRemoteForwardPortHint",
    ]) {
      assert.doesNotMatch(strings[key], /stdio|fallback/i, `${locale}: ${key}`);
    }
    if (["zh", "zh-TW", "ja"].includes(locale)) {
      assert.ok(
        strings.remoteSshErrForwardFailed.includes("。" + strings.remoteSshGatewayHelp),
        locale
      );
    }
  }
});

test("Remote SSH force revoke uses a single checkbox-gated modal and aborts on cancel", async () => {
  for (const [mode, labelKey, titleKey, detailKey, actionKey] of [
    [
      "old",
      "remoteSshForceRevokeOld",
      "remoteSshForceRevokeOldConfirmTitle",
      "remoteSshForceRevokeOldConfirm",
      "remoteSshForceRevokeOldConfirmAction",
    ],
    [
      "all",
      "remoteSshForceRevokeAll",
      "remoteSshForceRevokeAllConfirmTitle",
      "remoteSshForceRevokeAllConfirm",
      "remoteSshForceRevokeAllConfirmAction",
    ],
  ]) {
    const revokeCalls = [];
    const profile = { id: "p1", label: "Prod", host: "prod", identityTxn: { phase: "rotating" } };
    const cancelled = remoteSshTabHarness(profile, undefined, undefined, {
      onConfirm: () => "cancel",
      remoteSsh: {
        forceRevoke: async (...args) => {
          revokeCalls.push(args);
          return { status: "ok" };
        },
      },
    });
    await cancelled.find(cancelled.render(), (el) => el.labelKey === labelKey).click();
    assert.equal(cancelled.confirmCalls.length, 1);
    const modal = cancelled.confirmCalls[0];
    assert.equal(modal.title, cancelled.strings[titleKey]);
    assert.equal(modal.detail, cancelled.strings[detailKey]);
    assert.equal(modal.checkboxLabel, cancelled.strings.remoteSshForceRevokeSecondConfirm);
    assert.equal(modal.checkboxChecked, false);
    assert.equal(modal.actions[0].defaultFocus, true);
    assert.equal(modal.actions[1].tone, "danger");
    assert.equal(modal.actions[1].requireCheckbox, true);
    assert.equal(modal.actions[1].label, cancelled.strings[actionKey]);
    assert.equal(revokeCalls.length, 0);

    const confirmed = remoteSshTabHarness(profile, undefined, undefined, {
      onConfirm: () => "revoke",
      remoteSsh: {
        forceRevoke: async (...args) => {
          revokeCalls.push(args);
          return { status: "ok" };
        },
      },
    });
    await confirmed.find(confirmed.render(), (el) => el.labelKey === labelKey).click();
    assert.equal(confirmed.confirmCalls.length, 1);
    assert.deepEqual(revokeCalls, [["p1", mode, true]]);
  }
});

test("Remote SSH delete, cleanup-failure delete, isolation toggle, and legacy migration use themed modals", async () => {
  const profile = { id: "p1", label: "Prod", host: "prod", runtimeMode: "account-default" };

  // Delete cancelled -> no cleanup or delete command
  let cleanupCalls = 0;
  const cancelDelete = remoteSshTabHarness(profile, undefined, undefined, {
    onConfirm: () => "cancel",
    remoteSsh: {
      cleanup: async () => {
        cleanupCalls += 1;
        return { status: "ok" };
      },
    },
  });
  await cancelDelete.find(cancelDelete.render(), (el) => el.labelKey === "remoteSshDelete").click();
  assert.equal(cancelDelete.confirmCalls.length, 1);
  assert.equal(cancelDelete.confirmCalls[0].actions[0].defaultFocus, true);
  assert.equal(cancelDelete.confirmCalls[0].actions[1].tone, "danger");
  assert.equal(cleanupCalls, 0);
  assert.equal(cancelDelete.commands.length, 0);

  // Delete confirmed, remote cleanup fails -> second themed modal shows error detail; cancel aborts delete
  const cleanupFailCancel = remoteSshTabHarness(profile, undefined, undefined, {
    onConfirm: (_opts, callNum) => (callNum === 1 ? "delete" : "cancel"),
    remoteSsh: { cleanup: async () => ({ status: "error", message: "ssh unreachable" }) },
  });
  await cleanupFailCancel
    .find(cleanupFailCancel.render(), (el) => el.labelKey === "remoteSshDelete")
    .click();
  assert.equal(cleanupFailCancel.confirmCalls.length, 2);
  assert.match(cleanupFailCancel.confirmCalls[1].detail, /ssh unreachable/);
  assert.equal(cleanupFailCancel.confirmCalls[1].actions[0].defaultFocus, true);
  assert.equal(cleanupFailCancel.confirmCalls[1].actions[1].tone, "danger");
  assert.equal(cleanupFailCancel.commands.length, 0);

  // Isolation toggle -> themed modal; cancel aborts setRuntimeMode
  const runtimeModeCalls = [];
  const isoHarness = remoteSshTabHarness(
    profile,
    undefined,
    { status: "ok", statuses: [], profileIsolationAvailable: true, bindingSecurity: null },
    {
      onConfirm: () => "cancel",
      remoteSsh: {
        setRuntimeMode: async (...args) => {
          runtimeModeCalls.push(args);
          return { status: "ok" };
        },
      },
    }
  );
  await new Promise((resolve) => setImmediate(resolve));
  await isoHarness
    .find(isoHarness.render(), (el) => el.labelKey === "remoteSshEnableIsolation")
    .click();
  assert.equal(isoHarness.confirmCalls.length, 1);
  assert.equal(isoHarness.confirmCalls[0].actions[0].defaultFocus, true);
  assert.equal(isoHarness.confirmCalls[0].actions[1].tone, "danger");
  assert.equal(runtimeModeCalls.length, 0);

  // Legacy migration -> themed modal; confirm retries deploy with legacyMigrationConfirmed: true
  const deployCalls = [];
  const migrationHarness = remoteSshTabHarness(
    profile,
    async (_id, options) => {
      deployCalls.push(options || null);
      if (!options) return { status: "error", reason: "legacy_deployment_confirmation_required" };
      return { status: "ok" };
    },
    undefined,
    { onConfirm: () => "migrate" }
  );
  migrationHarness
    .find(migrationHarness.render(), (el) => el.labelKey === "remoteSshDeploy")
    .click();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(migrationHarness.confirmCalls.length, 1);
  assert.equal(
    migrationHarness.confirmCalls[0].title,
    migrationHarness.strings.remoteSshLegacyMigrationConfirmTitle
  );
  assert.equal(migrationHarness.confirmCalls[0].actions[0].defaultFocus, true);
  assert.equal(migrationHarness.confirmCalls[0].actions[1].tone, "danger");
  assert.deepEqual(JSON.parse(JSON.stringify(deployCalls)), [
    null,
    { legacyMigrationConfirmed: true },
  ]);
});

test("Remote SSH edit form isolates from background status/progress rerenders and syncs transport lock in place", () => {
  const profile = { id: "p1", label: "Prod", host: "user@prod.example.com" };
  const h = remoteSshTabHarness(profile);
  const editBtn = h.find(h.render(), (el) => el.labelKey === "remoteSshEdit");
  assert.ok(editBtn);
  editBtn.click();

  const editTree = h.render();
  const renderCountBefore = h.renderCalls.length;

  // Verify label htmlFor/id association and data-settings-focus-key on edit controls.
  const allNodes = [];
  const walk = (node) => {
    allNodes.push(node);
    for (const c of node.children) walk(c);
  };
  walk(editTree);
  const labels = allNodes.filter((n) => n.tagName === "label");
  assert.ok(labels.length >= 6, "edit form should render labels for all fields");
  for (const lbl of labels) {
    assert.ok(lbl.htmlFor, `label "${lbl.textContent}" must set htmlFor`);
    const linked = allNodes.find((n) => n.id === lbl.htmlFor);
    assert.ok(linked, `label htmlFor="${lbl.htmlFor}" must match a control id`);
    assert.ok(
      linked["data-settings-focus-key"],
      `control id="${lbl.htmlFor}" must set data-settings-focus-key`
    );
  }

  // Transport picker starts enabled while idle.
  const transportEntry = h.selectors[0];
  assert.equal(transportEntry.disabled, false);

  // Background status + progress events while editing must NOT trigger ops.requestRender.
  h.pushStatus({ profileId: "p1", status: "connected" });
  h.pushProgress({ profileId: "p1", step: "check-node", status: "done" });
  assert.equal(
    h.renderCalls.length,
    renderCountBefore,
    "background events must not rebuild the panel while view.editing is open"
  );
  // In-place sync must disable transport picker and update the edit header status badge.
  assert.equal(transportEntry.disabled, true);
  const headerBadge = allNodes.find(
    (n) => n.tagName === "span" && n.className.includes("remote-ssh-status-badge")
  );
  assert.ok(headerBadge, "edit form header should render a status badge");
  assert.ok(headerBadge.className.includes("remote-ssh-status-connected"));

  // Disconnecting unlocks the transport picker in place.
  h.pushStatus({ profileId: "p1", status: "idle" });
  assert.equal(h.renderCalls.length, renderCountBefore);
  assert.equal(transportEntry.disabled, false);

  // Closing edit form resumes background preserveScroll rerenders.
  const cancelBtn = allNodes.find((n) => n.labelKey === "remoteSshCancel");
  cancelBtn.click();
  h.render();
  const afterCloseCount = h.renderCalls.length;
  h.pushStatus({ profileId: "p1", status: "connecting" });
  assert.equal(h.renderCalls.length, afterCloseCount + 1);
  assert.equal(h.renderCalls[h.renderCalls.length - 1].preserveScroll, true);
});

test("Remote SSH localized error fallbacks and label placeholder exist across all 7 locales", async () => {
  const allStrings = settingsStrings();
  const keys = [
    "remoteSshErrSettingsApiUnavailable",
    "remoteSshErrUnknown",
    "remoteSshErrRuntimeModeSwitchFailed",
    "remoteSshErrCopyFailed",
    "remoteSshErrIdentityRevokeFailed",
    "remoteSshErrAuthenticateFailed",
    "remoteSshErrOpenTerminalFailed",
    "remoteSshErrDeployFailed",
    "remoteSshErrClipboardUnavailable",
    "remoteSshStorageBackendUnknown",
    "remoteSshFieldLabelPlaceholder",
  ];
  for (const lang of SUPPORTED_LANGS) {
    for (const key of keys) {
      assert.equal(typeof allStrings[lang][key], "string", `${lang}.${key} must be a string`);
      assert.ok(allStrings[lang][key].trim().length > 0, `${lang}.${key} must be non-empty`);
      if (lang !== "en") {
        assert.notEqual(
          allStrings[lang][key],
          allStrings.en[key],
          `${lang}.${key} must be translated`
        );
      }
    }
  }

  // Runtime check in Japanese: failed authenticate with no message uses localized fallback.
  const profile = { id: "p1", label: "Prod", host: "prod" };
  const jaHarness = remoteSshTabHarness(profile, undefined, undefined, {
    lang: "ja",
    remoteSsh: {
      authenticate: async () => ({ status: "error" }),
    },
  });
  jaHarness.find(jaHarness.render(), (el) => el.labelKey === "remoteSshAuthenticate").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(jaHarness.toasts[0], allStrings.ja.remoteSshErrAuthenticateFailed);
});

test("authBtn, termBtn, and saveBtn lock while pending, block duplicate clicks, toast on rejection, and unlock", async () => {
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const profile = {
    id: "p1",
    label: "Prod",
    host: "prod.example",
    deployStamp: "stamp-1",
    remoteHome: "/home/dev",
    routingNonce: "nonce-1",
  };
  let authCalls = 0;
  let termCalls = 0;
  let saveCalls = 0;
  let authDef = deferred();
  let termDef = deferred();
  let saveDef = deferred();

  const h = remoteSshTabHarness(profile, undefined, undefined, {
    settingsAPI: {
      command: () => {
        saveCalls += 1;
        return saveDef.promise;
      },
    },
    remoteSsh: {
      authenticate: () => {
        authCalls += 1;
        return authDef.promise;
      },
      openTerminal: () => {
        termCalls += 1;
        return termDef.promise;
      },
    },
  });

  // authBtn pending lock + rejection toast
  const authBtn = h.find(h.render(), (el) => el.labelKey === "remoteSshAuthenticate");
  authBtn.click();
  assert.equal(authCalls, 1);
  const authBtnPending = h.find(h.render(), (el) => el.labelKey === "remoteSshAuthenticate");
  assert.equal(authBtnPending.pending, true);
  authBtnPending.click();
  assert.equal(authCalls, 1, "duplicate authBtn clicks must be blocked while pending");
  authDef.reject(new Error("ssh boom"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.toasts.some((t) => t.includes("ssh boom")));
  const authBtnAfter = h.find(h.render(), (el) => el.labelKey === "remoteSshAuthenticate");
  assert.equal(authBtnAfter.pending, false);

  // termBtn pending lock + rejection toast
  const termBtn = h.find(h.render(), (el) => el.labelKey === "remoteSshOpenTerminal");
  termBtn.click();
  assert.equal(termCalls, 1);
  const termBtnPending = h.find(h.render(), (el) => el.labelKey === "remoteSshOpenTerminal");
  assert.equal(termBtnPending.pending, true);
  termBtnPending.click();
  assert.equal(termCalls, 1, "duplicate termBtn clicks must be blocked while pending");
  termDef.reject(new Error("terminal boom"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.toasts.some((t) => t.includes("terminal boom")));
  const termBtnAfter = h.find(h.render(), (el) => el.labelKey === "remoteSshOpenTerminal");
  assert.equal(termBtnAfter.pending, false);

  // saveBtn pending lock + rejection unlocks button
  const editBtn = h.find(h.render(), (el) => el.labelKey === "remoteSshEdit");
  editBtn.click();
  const saveBtn = h.find(h.render(), (el) => el.labelKey === "remoteSshSave");
  saveBtn.click();
  assert.equal(saveCalls, 1);
  const saveBtnPending = h.find(h.render(), (el) => el.labelKey === "remoteSshSave");
  assert.equal(saveBtnPending.pending, true);
  saveBtnPending.click();
  assert.equal(saveCalls, 1, "duplicate saveBtn clicks must be blocked while pending");
  saveDef.reject(new Error("save boom"));
  await new Promise((resolve) => setImmediate(resolve));
  const saveBtnAfter = h.find(h.render(), (el) => el.labelKey === "remoteSshSave");
  assert.equal(saveBtnAfter.pending, false);
});
