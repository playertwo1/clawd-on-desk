"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const ROOT = path.join(__dirname, "..");
const { getAllAgents, getAgentName, getAgentLabelMap } = require(
  path.join(ROOT, "agents", "registry")
);
const { buildSessionSnapshot } = require(path.join(ROOT, "src", "state-session-snapshot"));
const { initMobilePreviewServer } = require(
  path.join(ROOT, "src", "network", "mobile-preview-server")
);
const { resolveStrings } = require(path.join(ROOT, "src", "network", "mobile-pwa-i18n"));

function hexToRgb(hex) {
  const clean = hex.replace("#", "").trim();
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("PWA opt-in alerts, light mode, recovery controls, and shared agent names", () => {
  const pwaHtml = fs.readFileSync(path.join(ROOT, "pwa", "index.html"), "utf8");
  const pwaCss = fs.readFileSync(path.join(ROOT, "pwa", "style.css"), "utf8");
  const pwaJs = fs.readFileSync(path.join(ROOT, "pwa", "app.js"), "utf8");

  it("removes automatic Notification.requestPermission() on WebSocket connect and adds explicit opt-in controls", () => {
    // Ensure onStateChange does not auto-call notifier.requestPermission()
    const onStateChangeBlock = pwaJs.match(
      /this\.connection\.onStateChange\s*=\s*function\s*\([\s\S]*?\n\s{6}\};/
    );
    assert.ok(onStateChangeBlock, "Expected onStateChange handler in pwa/app.js");
    assert.doesNotMatch(onStateChangeBlock[0], /requestPermission\(/);

    // Explicit opt-in banner & Settings controls
    assert.match(pwaHtml, /id="alerts-banner-container"/);
    assert.match(pwaJs, /id="btn-enable-alerts"/);
    assert.match(pwaJs, /id="btn-dismiss-alerts"/);
    assert.match(pwaJs, /id="btn-settings-enable-alerts"/);
    assert.match(pwaJs, /id="settings-notif-status"/);
  });

  it("adds Settings Reconnect and Re-pair recovery actions", () => {
    assert.match(pwaJs, /id="btn-settings-reconnect"/);
    assert.match(pwaJs, /id="btn-settings-repair"/);
    assert.match(pwaJs, /reconnectNow\(\)/);
    assert.match(pwaJs, /showManualPairing\(\)/);
  });

  it("provides media-scoped theme-color tags and AA prefers-color-scheme: light palette", () => {
    assert.match(
      pwaHtml,
      /<meta name="theme-color" content="#f5f5f7" media="\(prefers-color-scheme: light\)">/
    );
    assert.match(
      pwaHtml,
      /<meta name="theme-color" content="#111318" media="\(prefers-color-scheme: dark\)">/
    );
    assert.match(pwaCss, /@media\s*\(prefers-color-scheme:\s*light\)\s*\{/);

    const lightMatch = pwaCss.match(
      /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );
    assert.ok(lightMatch, "Expected light-mode :root block in pwa/style.css");
    const tokens = {};
    for (const [, k, v] of lightMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      tokens[k] = v.trim();
    }
    for (const fgKey of [
      "--text",
      "--muted",
      "--faint",
      "--subtle",
      "--accent",
      "--green",
      "--blue",
      "--orange",
      "--red",
      "--amber",
    ]) {
      assert.ok(
        contrast(tokens[fgKey], tokens["--card"]) >= 4.5,
        `PWA light ${fgKey} (${tokens[fgKey]}) on --card (${tokens["--card"]}) < 4.5:1`
      );
    }
    assert.ok(
      contrast(tokens["--on-accent"], tokens["--accent"]) >= 4.5,
      "PWA light --on-accent on --accent must be >= 4.5:1"
    );
  });

  it("provides localized i18n keys for opt-in alerts and recovery controls across all locales", () => {
    const requiredKeys = [
      "settingsReconnect",
      "settingsRepair",
      "settingsNotifications",
      "alertsBannerTitle",
      "alertsBannerBody",
      "alertsEnableBtn",
      "alertsNotNowBtn",
      "alertsStatusEnabled",
      "alertsStatusBlocked",
      "alertsStatusOff",
      "alertsStatusUnsupported",
    ];
    for (const lang of ["en", "zh", "zh-TW", "ko", "ja", "pt-BR", "es"]) {
      const strings = resolveStrings(lang);
      for (const key of requiredKeys) {
        assert.ok(
          typeof strings[key] === "string" && strings[key].length > 0,
          `Missing ${lang}.${key}`
        );
      }
    }
  });

  it("exposes all 29 registry agent names via registry helpers, desktop snapshot, and mobile server HTML", async (t) => {
    const allAgents = getAllAgents();
    const map = getAgentLabelMap();
    assert.strictEqual(Object.keys(map).length, allAgents.length);
    assert.ok(allAgents.length >= 29);
    for (const entry of allAgents) {
      assert.strictEqual(getAgentName(entry.id), entry.name);
      assert.strictEqual(map[entry.id], entry.name);
    }
    assert.strictEqual(getAgentName("unknown-agent-xyz"), null);

    // Desktop session snapshot carries agentLabels
    const snap = buildSessionSnapshot(new Map());
    assert.deepStrictEqual(snap.agentLabels, map);

    // Mobile preview server injects __CLAWD_AGENT_LABELS__ into index.html
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-agent-labels-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const server = initMobilePreviewServer({
      sessions: new Map(),
      tokenPath: path.join(dir, "token.json"),
      listenHost: "127.0.0.1",
      listenPorts: [0],
    });
    t.after(() => server.cleanup());
    const port = await server.start();

    const html = await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/mobile/`, (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve(body));
        })
        .on("error", reject);
    });
    assert.ok(html.includes("window.__CLAWD_AGENT_LABELS__ ="));
    assert.ok(html.includes('"claude-code":"Claude Code"'));
    assert.ok(html.includes('"cursor-agent":"Cursor Agent"'));
  });
});
