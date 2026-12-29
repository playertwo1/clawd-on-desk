"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright-core");
const axeSource = require("axe-core").source;
const { resolveStrings } = require("../src/network/mobile-pwa-i18n");

const ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT, "src");
const PWA_DIR = path.join(ROOT, "pwa");
const APT_HTML = path.join(ROOT, "distribution", "apt", "index.html");
const ASSETS_DIR = path.join(ROOT, "assets");
const APP_VERSION = require("../package.json").version;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function findChromiumExecutable() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === "linux") {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser"
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else if (process.platform === "win32") {
    const roots = [
      process.env["PROGRAMFILES"],
      process.env["PROGRAMFILES(X86)"],
      process.env["LOCALAPPDATA"],
    ].filter(Boolean);
    for (const base of roots) {
      candidates.push(
        path.join(base, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(base, "Microsoft", "Edge", "Application", "msedge.exe")
      );
    }
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }

  const pwCache = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(pwCache)) {
    for (const entry of fs.readdirSync(pwCache)) {
      if (!entry.startsWith("chromium-")) continue;
      for (const rel of [
        path.join("chrome-linux", "chrome"),
        path.join("chrome-linux64", "chrome"),
        path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        path.join("chrome-win", "chrome.exe"),
      ]) {
        const full = path.join(pwCache, entry, rel);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return null;
}

function renderPwaIndexHtml(raw) {
  const strings = resolveStrings("en");
  const stringsJson = JSON.stringify(strings).replaceAll("<", "\\u003c");
  return raw
    .replaceAll("__CLAWD_APP_VERSION__", APP_VERSION)
    .replaceAll("__CLAWD_LANG__", "en")
    .replaceAll("__CLAWD_STRINGS_JSON__", stringsJson)
    .replaceAll("__CLAWD_T_PAIR_LABEL__", strings.pairLabel)
    .replaceAll("__CLAWD_T_PAIR_SUBMIT__", strings.pairSubmit)
    .replaceAll("__CLAWD_T_NAV_SESSIONS__", strings.navSessions)
    .replaceAll("__CLAWD_T_NAV_SETTINGS__", strings.navSettings)
    .replaceAll("__CLAWD_T_NAV_PRIMARY__", strings.navPrimaryLabel)
    .replaceAll("__CLAWD_T_APP_TITLE__", strings.navAppTitle);
}

function startStaticFixtureServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
      let filePath = null;
      let transform = null;

      if (urlPath === "/mobile/" || urlPath === "/mobile/index.html") {
        filePath = path.join(PWA_DIR, "index.html");
        transform = (buf) => renderPwaIndexHtml(buf.toString("utf8"));
      } else if (urlPath === "/mobile/a11y-base.css") {
        filePath = path.join(SRC_DIR, "a11y-base.css");
      } else if (urlPath.startsWith("/mobile/")) {
        filePath = path.join(PWA_DIR, urlPath.slice("/mobile/".length));
      } else if (urlPath === "/apt/index.html") {
        filePath = APT_HTML;
      } else if (urlPath.startsWith("/src/")) {
        filePath = path.join(SRC_DIR, urlPath.slice("/src/".length));
      } else if (urlPath.startsWith("/assets/")) {
        filePath = path.join(ASSETS_DIR, urlPath.slice("/assets/".length));
      }

      if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const raw = fs.readFileSync(filePath);
      const body = transform ? transform(raw) : raw;
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(body);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function rectsOverlap(a, b) {
  return !(
    a.right <= b.left + 0.5 ||
    b.right <= a.left + 0.5 ||
    a.bottom <= b.top + 0.5 ||
    b.bottom <= a.top + 0.5
  );
}

async function runAxeAudit(page, rules) {
  await page.addScriptTag({ content: axeSource });
  return page.evaluate((ruleList) => {
    return window.axe.run(document, {
      runOnly: { type: "rule", values: ruleList },
    });
  }, rules);
}

describe("accessibility static contracts", () => {
  it("defines descriptive <title> elements on bubble, permission-queue, and update-bubble", () => {
    for (const file of ["bubble.html", "permission-queue.html", "update-bubble.html"]) {
      const html = fs.readFileSync(path.join(SRC_DIR, file), "utf8");
      const match = html.match(/<title>([^<]+)<\/title>/i);
      assert.ok(match && match[1].trim().length > 0, `${file} must define a non-empty <title>`);
    }
  });

  it("allows 'self' in style-src CSP on inline-only Electron windows loading a11y-base.css", () => {
    for (const file of [
      "update-bubble.html",
      "session-hud.html",
      "roam-fence-picker.html",
      "quota-ring.html",
    ]) {
      const html = fs.readFileSync(path.join(SRC_DIR, file), "utf8");
      assert.match(
        html,
        /style-src\s+'self'\s+'unsafe-inline'/,
        `${file} must allow style-src 'self'`
      );
      assert.ok(html.includes('href="a11y-base.css"'), `${file} must link a11y-base.css`);
    }
  });

  it("keeps distribution/apt/index.html self-contained with one <main> and one <h1>", () => {
    const html = fs.readFileSync(APT_HTML, "utf8");
    assert.doesNotMatch(
      html,
      /<link\b[^>]*rel=["']stylesheet["']/i,
      "APT page must stay self-contained"
    );
    assert.equal((html.match(/<main\b/gi) || []).length, 1, "APT page must have one <main>");
    assert.equal((html.match(/<h1\b/gi) || []).length, 1, "APT page must have one <h1>");
  });

  it("does not lock pwa/manifest.json orientation to portrait", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PWA_DIR, "manifest.json"), "utf8"));
    assert.notEqual(manifest.orientation, "portrait");
  });

  it("defines shared accessibility tokens and reduced-motion utilities in src/a11y-base.css", () => {
    const css = fs.readFileSync(path.join(SRC_DIR, "a11y-base.css"), "utf8");
    assert.match(css, /--a11y-target-min:\s*24px/);
    assert.match(css, /\.sr-only\s*\{[\s\S]*clip-path:\s*inset\(50%\)/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /:root\[data-reduced-motion="true"\]/);
  });

  it("applies .a11y-target or --a11y-target-min to .queue-close, .hud-retry-btn, and .session-title-input", () => {
    const queueHtml = fs.readFileSync(path.join(SRC_DIR, "permission-queue.html"), "utf8");
    const hudRenderer = fs.readFileSync(path.join(SRC_DIR, "session-hud-renderer.js"), "utf8");
    const dashHtml = fs.readFileSync(path.join(SRC_DIR, "dashboard.html"), "utf8");
    const dashRenderer = fs.readFileSync(path.join(SRC_DIR, "dashboard-renderer.js"), "utf8");

    assert.match(queueHtml, /class="queue-close a11y-target"/);
    assert.match(hudRenderer, /hud-retry-btn a11y-target/);
    assert.match(
      dashHtml,
      /\.session-title-input\s*\{[^}]*min-height:\s*var\(--a11y-target-min,\s*24px\)/
    );
    assert.doesNotMatch(dashHtml, /\.session-title-input\s*\{[^}]*height:\s*22px/);
    assert.match(dashRenderer, /input\.classList\.add\("a11y-target"\)/);
  });

  it("applies shared a11y target helpers and row-scoped disclosure labels in Settings", () => {
    const primitives = fs.readFileSync(path.join(SRC_DIR, "settings-ui-primitives.js"), "utf8");
    const animOverrides = fs.readFileSync(
      path.join(SRC_DIR, "settings-tab-anim-overrides.js"),
      "utf8"
    );
    const settingsCss = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");
    const settingsI18n = fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8");

    assert.match(primitives, /toggle\.className\s*=\s*"row-desc-toggle a11y-target-hit"/);
    assert.match(primitives, /t\("rowDescToggleFor"\)/);
    assert.match(primitives, /toggle\.removeAttribute\("aria-describedby"\)/);

    const rowDescToggleForMatches = settingsI18n.match(
      /rowDescToggleFor:\s*"[^"]*\{label\}[^"]*"/g
    );
    assert.equal(
      rowDescToggleForMatches ? rowDescToggleForMatches.length : 0,
      7,
      "all 7 locales in src/settings-i18n.js must define rowDescToggleFor with {label}"
    );

    assert.match(animOverrides, /badge\.className\s*=\s*"anim-override-reset-chip a11y-target"/);
    assert.match(
      settingsCss,
      /\.anim-override-reset-chip\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;/
    );
    assert.match(
      settingsCss,
      /\.anim-override-slider-row input\[type="range"\]\s*\{[^}]*height:\s*var\(--a11y-target-min,\s*24px\)/
    );
    assert.doesNotMatch(
      settingsCss,
      /\.anim-override-slider-row input\[type="range"\]\s*\{[^}]*height:\s*22px/
    );
  });
});

describe("Playwright + axe-core accessibility audit", () => {
  const executablePath = findChromiumExecutable();
  let browser = null;
  let server = null;
  let baseUrl = "";

  before(async () => {
    if (!executablePath) return;
    const started = await startStaticFixtureServer();
    server = started.server;
    baseUrl = started.baseUrl;
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });
  });

  after(async () => {
    if (browser) await browser.close();
    if (server) await new Promise((r) => server.close(r));
  });

  const STRUCTURAL_RULES = [
    "document-title",
    "landmark-one-main",
    "page-has-heading-one",
    "region",
  ];

  const DESKTOP_PAGES = [
    "bubble.html",
    "permission-queue.html",
    "update-bubble.html",
    "session-hud.html",
    "tutorial.html",
    "roam-fence-picker.html",
    "quota-ring.html",
    "settings.html",
    "dashboard.html",
    "permission-automation-confirmation.html",
    "resume-session-dialog.html",
  ];

  it("reports zero structural axe-core violations across all desktop windows", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext({ bypassCSP: true });
    try {
      for (const file of DESKTOP_PAGES) {
        const page = await context.newPage();
        if (file === "settings.html") {
          await page.addInitScript(() => {
            window.settingsAPI = {
              getSnapshot: () =>
                Promise.resolve({
                  prefs: { lang: "en", reducedMotion: false, textScale: 100 },
                  version: "1.8.0",
                }),
            };
          });
        }
        await page.goto(`${baseUrl}/src/${file}`, { waitUntil: "domcontentloaded" });
        if (file === "settings.html") {
          await page.waitForSelector("#content h1", { timeout: 5000 });
        }
        const results = await runAxeAudit(page, STRUCTURAL_RULES);
        assert.deepEqual(
          results.violations.map((v) => ({ id: v.id, nodes: v.nodes.length })),
          [],
          `${file} had axe-core violations: ${JSON.stringify(results.violations, null, 2)}`
        );
        await page.close();
      }
    } finally {
      await context.close();
    }
  });

  it("reports zero structural axe-core violations on PWA Sessions and Settings tabs", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/mobile/`, { waitUntil: "domcontentloaded" });

      const sessionsResults = await runAxeAudit(page, STRUCTURAL_RULES);
      assert.deepEqual(
        sessionsResults.violations.map((v) => ({ id: v.id, nodes: v.nodes.length })),
        [],
        `PWA Sessions tab violations: ${JSON.stringify(sessionsResults.violations, null, 2)}`
      );

      await page.click('.nav-tab[data-tab="settings"]');
      const settingsResults = await runAxeAudit(page, STRUCTURAL_RULES);
      assert.deepEqual(
        settingsResults.violations.map((v) => ({ id: v.id, nodes: v.nodes.length })),
        [],
        `PWA Settings tab violations: ${JSON.stringify(settingsResults.violations, null, 2)}`
      );
      await page.close();
    } finally {
      await context.close();
    }
  });

  it("reports zero structural axe-core violations on distribution/apt/index.html", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/apt/index.html`, { waitUntil: "domcontentloaded" });
      const results = await runAxeAudit(page, STRUCTURAL_RULES);
      assert.deepEqual(
        results.violations.map((v) => ({ id: v.id, nodes: v.nodes.length })),
        [],
        `APT page violations: ${JSON.stringify(results.violations, null, 2)}`
      );
      await page.close();
    } finally {
      await context.close();
    }
  });

  it("enforces >= 24x24px hit areas without overlap on compact icon buttons and checkbox", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext({
      bypassCSP: true,
      viewport: { width: 420, height: 320 },
    });
    try {
      // 1. Session HUD: .pin-btn and .open-folder-button
      const hudPage = await context.newPage();
      await hudPage.goto(`${baseUrl}/src/session-hud.html`, { waitUntil: "domcontentloaded" });
      const hudMetrics = await hudPage.evaluate(() => {
        const hud = document.getElementById("hud");
        hud.classList.add("has-pin");
        hud.innerHTML = `
          <button class="pin-btn" type="button" aria-label="Pin"><svg width="12" height="12"></svg></button>
          <div class="row">
            <div class="left"><span class="dot dot-running"></span><span class="title">clawd-on-desk</span></div>
            <div class="right">
              <span class="state-chip chip-working">Working</span>
              <button class="open-folder-button" type="button" aria-label="Open folder"><svg width="12" height="12"></svg></button>
            </div>
          </div>`;
        const pin = hud.querySelector(".pin-btn").getBoundingClientRect();
        const folder = hud.querySelector(".open-folder-button").getBoundingClientRect();
        const chip = hud.querySelector(".state-chip").getBoundingClientRect();
        return { pin, folder, chip };
      });
      assert.ok(
        hudMetrics.pin.width >= 24 && hudMetrics.pin.height >= 24,
        `pin-btn too small: ${JSON.stringify(hudMetrics.pin)}`
      );
      assert.ok(
        hudMetrics.folder.width >= 24 && hudMetrics.folder.height >= 24,
        `open-folder-button too small: ${JSON.stringify(hudMetrics.folder)}`
      );
      assert.equal(
        rectsOverlap(hudMetrics.pin, hudMetrics.folder),
        false,
        "pin-btn must not overlap open-folder-button"
      );
      assert.equal(
        rectsOverlap(hudMetrics.folder, hudMetrics.chip),
        false,
        "open-folder-button must not overlap state-chip"
      );
      await hudPage.close();

      // 2. Dashboard: .quota-refresh-button and .hide-session-button
      const dashPage = await context.newPage();
      await dashPage.goto(`${baseUrl}/src/dashboard.html`, { waitUntil: "domcontentloaded" });
      const dashMetrics = await dashPage.evaluate(() => {
        const quota = document.getElementById("quotaSummary");
        quota.hidden = false;
        quota.innerHTML = `
          <div class="quota-section">
            <div class="quota-section-titlebar">
              <span class="quota-section-header">Kimi</span>
              <span class="quota-refresh-feedback"></span>
              <button type="button" class="quota-refresh-button is-refreshing">
                <span class="quota-refresh-icon">↻</span>
                <span class="quota-refresh-label">Refreshing...</span>
              </button>
            </div>
          </div>`;
        const content = document.getElementById("content");
        content.innerHTML = `
          <div class="card" style="position:relative;padding:12px;">
            <div class="card-title">Demo session</div>
            <button type="button" class="hide-session-button" aria-label="Hide">×</button>
          </div>`;
        return {
          refresh: quota.querySelector(".quota-refresh-button").getBoundingClientRect(),
          hide: content.querySelector(".hide-session-button").getBoundingClientRect(),
        };
      });
      assert.ok(
        dashMetrics.refresh.width >= 24 && dashMetrics.refresh.height >= 24,
        `quota-refresh-button too small: ${JSON.stringify(dashMetrics.refresh)}`
      );
      assert.ok(
        dashMetrics.hide.width >= 24 && dashMetrics.hide.height >= 24,
        `hide-session-button too small: ${JSON.stringify(dashMetrics.hide)}`
      );
      await dashPage.close();

      // 3. Permission automation confirmation: #suppress
      const confPage = await context.newPage();
      await confPage.goto(`${baseUrl}/src/permission-automation-confirmation.html`, {
        waitUntil: "domcontentloaded",
      });
      const confMetrics = await confPage.evaluate(() => {
        document.getElementById("title").textContent = "Confirm automation";
        document.getElementById("detail").textContent = "Review risk details.";
        document.getElementById("checkbox-label").textContent = "Don't show again";
        return {
          checkbox: document.getElementById("suppress").getBoundingClientRect(),
          labelText: document.getElementById("checkbox-label").getBoundingClientRect(),
        };
      });
      assert.ok(
        confMetrics.checkbox.width >= 24 && confMetrics.checkbox.height >= 24,
        `#suppress too small: ${JSON.stringify(confMetrics.checkbox)}`
      );
      assert.equal(
        rectsOverlap(confMetrics.checkbox, confMetrics.labelText),
        false,
        "#suppress must not overlap its label text"
      );
      await confPage.close();

      // 4. Permission Queue drawer: #queueClose
      const queuePage = await context.newPage();
      await queuePage.goto(`${baseUrl}/src/permission-queue.html`, {
        waitUntil: "domcontentloaded",
      });
      const queueMetrics = await queuePage.evaluate(() => {
        const card = document.getElementById("queueCard");
        card.classList.add("drawer");
        document.getElementById("queueTitle").textContent = "All 3 · 2 collapsed";
        document.getElementById("queueClose").textContent = "Collapse";
        return {
          close: document.getElementById("queueClose").getBoundingClientRect(),
          title: document.getElementById("queueTitle").getBoundingClientRect(),
        };
      });
      assert.ok(
        queueMetrics.close.width >= 24 && queueMetrics.close.height >= 24,
        `#queueClose too small: ${JSON.stringify(queueMetrics.close)}`
      );
      assert.equal(
        rectsOverlap(queueMetrics.close, queueMetrics.title),
        false,
        "#queueClose must not overlap #queueTitle"
      );
      await queuePage.close();

      // 5. Session HUD error state: .hud-retry-btn
      const hudErrPage = await context.newPage();
      await hudErrPage.goto(`${baseUrl}/src/session-hud.html`, { waitUntil: "domcontentloaded" });
      const hudErrMetrics = await hudErrPage.evaluate(() => {
        const hud = document.getElementById("hud");
        hud.innerHTML = `
          <div class="hud-error" role="alert">
            <span class="hud-error-message">Failed to load sessions</span>
            <button type="button" class="hud-retry-btn a11y-target">Retry</button>
          </div>`;
        return {
          retry: hud.querySelector(".hud-retry-btn").getBoundingClientRect(),
          msg: hud.querySelector(".hud-error-message").getBoundingClientRect(),
        };
      });
      assert.ok(
        hudErrMetrics.retry.width >= 24 && hudErrMetrics.retry.height >= 24,
        `.hud-retry-btn too small: ${JSON.stringify(hudErrMetrics.retry)}`
      );
      assert.equal(
        rectsOverlap(hudErrMetrics.retry, hudErrMetrics.msg),
        false,
        ".hud-retry-btn must not overlap .hud-error-message"
      );
      await hudErrPage.close();

      // 6. Dashboard inline rename: .session-title-input
      const dashRenamePage = await context.newPage();
      await dashRenamePage.goto(`${baseUrl}/src/dashboard.html`, { waitUntil: "domcontentloaded" });
      const renameMetrics = await dashRenamePage.evaluate(() => {
        const content = document.getElementById("content");
        content.innerHTML = `
          <div class="card">
            <div class="card-title-row">
              <div class="session-title-edit">
                <input class="session-title-input a11y-target" type="text" value="Demo session" />
              </div>
              <button type="button" class="hide-session-button" aria-label="Hide">×</button>
            </div>
          </div>`;
        return {
          input: content.querySelector(".session-title-input").getBoundingClientRect(),
          hide: content.querySelector(".hide-session-button").getBoundingClientRect(),
        };
      });
      assert.ok(
        renameMetrics.input.width >= 24 && renameMetrics.input.height >= 24,
        `.session-title-input too small: ${JSON.stringify(renameMetrics.input)}`
      );
      assert.equal(
        rectsOverlap(renameMetrics.input, renameMetrics.hide),
        false,
        ".session-title-input must not overlap .hide-session-button"
      );
      await dashRenamePage.close();
    } finally {
      await context.close();
    }
  });

  it("renders PWA without horizontal clipping in both portrait and landscape viewports", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    for (const [name, viewport] of [
      ["portrait", { width: 390, height: 844 }],
      ["landscape", { width: 844, height: 390 }],
    ]) {
      const context = await browser.newContext({ viewport });
      try {
        const page = await context.newPage();
        await page.goto(`${baseUrl}/mobile/`, { waitUntil: "domcontentloaded" });
        const sessionsLayout = await page.evaluate(() => ({
          docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          mainRect: document.getElementById("main-content").getBoundingClientRect(),
          navRect: document.getElementById("bottom-nav").getBoundingClientRect(),
          vh: window.innerHeight,
          vw: window.innerWidth,
        }));
        assert.equal(
          sessionsLayout.docOverflow,
          false,
          `PWA ${name} sessions overflowed horizontally`
        );
        assert.ok(
          sessionsLayout.navRect.bottom <= sessionsLayout.vh + 1,
          `PWA ${name} bottom nav clipped`
        );
        assert.ok(sessionsLayout.mainRect.height > 100, `PWA ${name} main region collapsed`);

        await page.click('.nav-tab[data-tab="settings"]');
        const settingsOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth > document.documentElement.clientWidth
        );
        assert.equal(settingsOverflow, false, `PWA ${name} settings overflowed horizontally`);
        await page.close();
      } finally {
        await context.close();
      }
    }
  });

  it("halts animations and slide transitions under prefers-reduced-motion and data-reduced-motion", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");

    async function assertMotionHalted(mode) {
      const context = await browser.newContext({
        bypassCSP: true,
        viewport: { width: 420, height: 420 },
      });
      try {
        const prepare = async (page) => {
          if (mode === "media") {
            await page.emulateMedia({ reducedMotion: "reduce" });
          } else {
            await page.evaluate(() => {
              document.documentElement.dataset.reducedMotion = "true";
            });
          }
        };

        // 1. PWA: pulse, breathe, permission-glow, toast-in (also verify in-app toggle)
        const pwaPage = await context.newPage();
        await pwaPage.goto(`${baseUrl}/mobile/`, { waitUntil: "domcontentloaded" });
        if (mode === "media") {
          await pwaPage.emulateMedia({ reducedMotion: "reduce" });
        } else {
          await pwaPage.click('.nav-tab[data-tab="settings"]');
          await pwaPage.click("#toggle-reduced-motion");
          const attr = await pwaPage.evaluate(() => document.documentElement.dataset.reducedMotion);
          assert.equal(attr, "true", "PWA reduce-motion toggle must set data-reduced-motion=true");
          await pwaPage.click('.nav-tab[data-tab="sessions"]');
        }
        const pwaAnims = await pwaPage.evaluate(() => {
          const dot = document.getElementById("connection-dot");
          dot.className = "connection-dot reconnecting";
          const list = document.getElementById("session-list");
          list.innerHTML =
            '<div class="empty-state"><div class="empty-icon"></div></div><div class="permission-card"></div>';
          const toast = document.createElement("div");
          toast.className = "toast";
          document.getElementById("toast-container").appendChild(toast);
          return {
            dot: getComputedStyle(dot).animationName,
            breathe: getComputedStyle(list.querySelector(".empty-icon")).animationName,
            perm: getComputedStyle(list.querySelector(".permission-card")).animationName,
            toast: getComputedStyle(toast).animationName,
          };
        });
        assert.equal(pwaAnims.dot, "none", `[${mode}] PWA connection-dot pulse must stop`);
        assert.equal(pwaAnims.breathe, "none", `[${mode}] PWA empty-icon breathe must stop`);
        assert.equal(pwaAnims.perm, "none", `[${mode}] PWA permission-card glow must stop`);
        assert.equal(pwaAnims.toast, "none", `[${mode}] PWA toast-in must stop`);
        await pwaPage.close();

        // 2. Bubble: card slide transition + pill-marquee
        const bubblePage = await context.newPage();
        await bubblePage.goto(`${baseUrl}/src/bubble.html`, { waitUntil: "domcontentloaded" });
        await prepare(bubblePage);
        const bubbleMotion = await bubblePage.evaluate(() => {
          const card = document.getElementById("card");
          const pill = document.getElementById("toolPill");
          const text = document.getElementById("toolPillText");
          pill.classList.add("is-marquee");
          text.textContent = "VeryLongMcpToolNameForMarqueeCheck";
          return {
            cardTransition: getComputedStyle(card).transitionDuration,
            pillAnim: getComputedStyle(text).animationName,
          };
        });
        assert.equal(
          bubbleMotion.cardTransition,
          "0s",
          `[${mode}] bubble .card slide transition must stop`
        );
        assert.equal(bubbleMotion.pillAnim, "none", `[${mode}] bubble pill-marquee must stop`);
        await bubblePage.close();

        // 3. Update bubble: card slide transition
        const updatePage = await context.newPage();
        await updatePage.goto(`${baseUrl}/src/update-bubble.html`, {
          waitUntil: "domcontentloaded",
        });
        await prepare(updatePage);
        const updateTransition = await updatePage.evaluate(
          () => getComputedStyle(document.getElementById("card")).transitionDuration
        );
        assert.equal(
          updateTransition,
          "0s",
          `[${mode}] update-bubble .card slide transition must stop`
        );
        await updatePage.close();

        // 4. Session HUD: dot-pulse & bell-ring
        const hudPage = await context.newPage();
        await hudPage.goto(`${baseUrl}/src/session-hud.html`, { waitUntil: "domcontentloaded" });
        await prepare(hudPage);
        const hudAnims = await hudPage.evaluate(() => {
          const hud = document.getElementById("hud");
          hud.innerHTML =
            '<div class="row"><span class="dot dot-running"></span><span class="unread-bell"><svg></svg></span></div>';
          return {
            dot: getComputedStyle(hud.querySelector(".dot-running")).animationName,
            bell: getComputedStyle(hud.querySelector(".unread-bell svg")).animationName,
          };
        });
        assert.equal(hudAnims.dot, "none", `[${mode}] session-hud dot-running pulse must stop`);
        assert.equal(hudAnims.bell, "none", `[${mode}] session-hud bell-ring must stop`);
        await hudPage.close();

        // 5. Dashboard: quota-refresh-spin
        const dashPage = await context.newPage();
        await dashPage.goto(`${baseUrl}/src/dashboard.html`, { waitUntil: "domcontentloaded" });
        await prepare(dashPage);
        const dashAnim = await dashPage.evaluate(() => {
          const quota = document.getElementById("quotaSummary");
          quota.hidden = false;
          quota.innerHTML =
            '<button class="quota-refresh-button is-refreshing"><span class="quota-refresh-icon">↻</span></button>';
          return getComputedStyle(quota.querySelector(".quota-refresh-icon")).animationName;
        });
        assert.equal(dashAnim, "none", `[${mode}] dashboard quota-refresh-spin must stop`);
        await dashPage.close();
      } finally {
        await context.close();
      }
    }

    await assertMotionHalted("media");
    await assertMotionHalted("toggle");
  });

  it("reports zero axe-core label violations on Settings slider tabs (General, Notifications, Pet, Animation Overrides)", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext({
      bypassCSP: true,
      viewport: { width: 1080, height: 820 },
    });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        const snapshot = {
          lang: "en",
          reducedMotion: false,
          textScale: 100,
          size: "P:9",
          soundMuted: false,
          soundVolume: 0.75,
          theme: "clawd",
          themeOverrides: {},
        };
        const animCard = {
          id: "state:idle",
          slotType: "state",
          stateKey: "idle",
          triggerKind: "idle",
          label: "Idle",
          currentFile: "clawd-idle.svg",
          defaultFile: "clawd-idle.svg",
          supportsAutoReturn: true,
          supportsDuration: true,
          autoReturnMs: 3000,
          durationMs: 4000,
          suggestedDurationMs: 3000,
          transition: { in: 200, out: 150 },
        };
        window.settingsAPI = {
          getSnapshot: () => Promise.resolve({ prefs: snapshot, version: "1.8.0" }),
          getTextScaleContext: () => Promise.resolve({ percent: 100, min: 80, max: 200, step: 5 }),
          getSizeContext: () => Promise.resolve({ ui: 30, synced: true, overMax: false }),
          getPreviewSoundUrl: () => Promise.resolve(null),
          getAnimationOverridesData: () =>
            Promise.resolve({
              theme: { id: "clawd", name: "Clawd" },
              assets: [],
              sections: [{ id: "idle", cards: [animCard] }],
              cards: [animCard],
              sounds: [],
            }),
          onTextScaleContextChanged: () => () => {},
          onSizeContextChanged: () => () => {},
          onChanged: () => () => {},
          command: () => Promise.resolve({ status: "ok" }),
          update: () => Promise.resolve({ status: "ok" }),
        };
      });

      await page.goto(`${baseUrl}/src/settings.html`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("#content h1", { timeout: 5000 });

      const tabsToAudit = [
        { id: "general", expectedSlider: ".text-scale-slider" },
        { id: "notifications", expectedSlider: ".volume-slider" },
        { id: "pet", expectedSlider: ".size-slider" },
      ];

      for (const tab of tabsToAudit) {
        await page.evaluate((tabId) => {
          window.ClawdSettingsCore.ops.selectTab(tabId);
        }, tab.id);
        await page.waitForSelector(tab.expectedSlider, { timeout: 5000 });
        const results = await runAxeAudit(page, ["label"]);
        assert.deepEqual(
          results.violations.map((v) => ({
            id: v.id,
            nodes: v.nodes.map((n) => n.html),
          })),
          [],
          `Settings tab "${tab.id}" had axe-core label violations: ${JSON.stringify(results.violations, null, 2)}`
        );
      }

      // Animation Overrides tab: switch to animations subtab and expand the card drawer
      await page.evaluate(() => {
        const core = window.ClawdSettingsCore;
        core.runtime.animOverridesSubtab = "animations";
        core.runtime.expandedOverrideRowIds.add("state:idle");
        core.ops.selectTab("animOverrides");
      });
      await page.waitForSelector('.anim-override-slider-row input[type="range"]', {
        timeout: 5000,
      });
      const animRangeCount = await page
        .locator('.anim-override-slider-row input[type="range"]')
        .count();
      const animNumberCount = await page
        .locator('.anim-override-slider-row input[type="number"]')
        .count();
      assert.equal(
        animRangeCount,
        4,
        "expected 4 timing range sliders in expanded Animation Overrides drawer"
      );
      assert.equal(
        animNumberCount,
        4,
        "expected 4 paired timing number inputs in expanded Animation Overrides drawer"
      );

      const animResults = await runAxeAudit(page, ["label"]);
      assert.deepEqual(
        animResults.violations.map((v) => ({
          id: v.id,
          nodes: v.nodes.map((n) => n.html),
        })),
        [],
        `Settings tab "animOverrides" had axe-core label violations: ${JSON.stringify(animResults.violations, null, 2)}`
      );

      await page.close();
    } finally {
      await context.close();
    }
  });

  it("passes axe-core heading-order across all five onboarding steps and preserves keyboard focus", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext({
      bypassCSP: true,
      viewport: { width: 720, height: 700 },
    });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        let currentShortcuts = [
          {
            id: "togglePet",
            label: "Toggle Clawd",
            accelerator: "CommandOrControl+Shift+Alt+C",
            defaultAccelerator: "CommandOrControl+Shift+Alt+C",
          },
          {
            id: "permissionAllow",
            label: "Allow permission",
            accelerator: "CommandOrControl+Shift+Y",
            defaultAccelerator: "CommandOrControl+Shift+Y",
          },
          {
            id: "permissionDeny",
            label: "Deny permission",
            accelerator: "CommandOrControl+Shift+N",
            defaultAccelerator: "CommandOrControl+Shift+N",
          },
        ];
        let stateListener = null;
        const makeState = () => ({
          lang: "en",
          langs: ["en", "zh"],
          platform: "linux",
          i18n: {
            shortcutRecordButton: "Change",
            shortcutResetButton: "Reset",
            shortcutLabelTogglePet: "Toggle Clawd",
            shortcutLabelPermissionAllow: "Allow permission",
            shortcutLabelPermissionDeny: "Deny permission",
          },
          agents: {
            install: [
              { agentId: "claude-code", label: "Claude Code" },
              { agentId: "cursor", label: "Cursor" },
            ],
            cleanup: [{ agentId: "old-tool", label: "Old Tool" }],
            active: [{ agentId: "gemini-cli", label: "Gemini CLI" }],
          },
          shortcuts: currentShortcuts.map((s) => ({ ...s })),
        });
        window.tutorialAPI = {
          getState: () => Promise.resolve(makeState()),
          onState: (cb) => {
            stateListener = cb;
          },
          registerShortcut: async ({ actionId, accelerator }) => {
            currentShortcuts = currentShortcuts.map((s) =>
              s.id === actionId ? { ...s, accelerator } : s
            );
            if (stateListener) stateListener(makeState());
            return { status: "ok" };
          },
          resetShortcut: async ({ actionId }) => {
            currentShortcuts = currentShortcuts.map((s) =>
              s.id === actionId ? { ...s, accelerator: s.defaultAccelerator } : s
            );
            if (stateListener) stateListener(makeState());
            return { status: "ok" };
          },
          finish: () => {},
          openSettingsTab: () => {},
        };
      });

      await page.goto(`${baseUrl}/src/tutorial.html`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(".body.step-welcome h1");

      // Step 1: Welcome
      let headingAudit = await runAxeAudit(page, ["heading-order"]);
      assert.deepEqual(headingAudit.violations, [], "Step 1 heading-order violations");

      // Step 1 -> Step 2 (Agents)
      await page.click('[data-focus-key="footer:primary"]');
      await page.waitForSelector(".body.step-agents h1");
      headingAudit = await runAxeAudit(page, ["heading-order"]);
      assert.deepEqual(headingAudit.violations, [], "Step 2 heading-order violations");
      assert.equal(
        await page.evaluate(() => document.activeElement && document.activeElement.tagName),
        "H1",
        "Step 2 transition must focus the step <h1>"
      );

      // Step 2: Toggle checkbox with Space and verify focus remains on that exact checkbox
      await page.focus('[data-focus-key="agent:install:cursor"]');
      await page.keyboard.press("Space");
      const activeAfterToggle = await page.evaluate(() => ({
        tag: document.activeElement && document.activeElement.tagName,
        focusKey: document.activeElement && document.activeElement.getAttribute("data-focus-key"),
        checked: document.activeElement && document.activeElement.checked,
      }));
      assert.deepEqual(activeAfterToggle, {
        tag: "INPUT",
        focusKey: "agent:install:cursor",
        checked: false,
      });

      // Step 2 -> Step 3 (Shortcuts)
      await page.click('[data-focus-key="footer:skip-step"]');
      await page.waitForSelector(".body.step-shortcuts h1");
      headingAudit = await runAxeAudit(page, ["heading-order"]);
      assert.deepEqual(headingAudit.violations, [], "Step 3 heading-order violations");
      assert.equal(
        await page.evaluate(() => document.activeElement && document.activeElement.tagName),
        "H1",
        "Step 3 transition must focus the step <h1>"
      );

      // Step 3: Verify unique action-specific button aria-labels starting with visible text
      const tutorialButtons = await page.evaluate(() =>
        Array.from(document.querySelectorAll(".sc-row.editable .sc-btn")).map((btn) => ({
          text: btn.textContent.trim(),
          ariaLabel: btn.getAttribute("aria-label"),
        }))
      );
      assert.ok(tutorialButtons.length === 6, "Step 3 should render 6 shortcut action buttons");
      assert.equal(
        new Set(tutorialButtons.map((b) => b.ariaLabel)).size,
        tutorialButtons.length,
        "Every Step 3 shortcut button must have a unique aria-label"
      );
      for (const btn of tutorialButtons) {
        assert.ok(
          btn.ariaLabel && btn.ariaLabel.startsWith(`${btn.text}: `),
          `Step 3 button aria-label "${btn.ariaLabel}" must start with visible text "${btn.text}: "`
        );
      }

      // Step 3: Start recording, cancel with Escape, then save a shortcut without dropping focus to body
      await page.focus('[data-focus-key="shortcut:permissionAllow:change"]');
      await page.keyboard.press("Enter");
      assert.notEqual(
        await page.evaluate(() => document.activeElement === document.body),
        true,
        "Starting shortcut recording must not drop focus to document.body"
      );
      await page.keyboard.press("Escape");
      assert.equal(
        await page.evaluate(
          () => document.activeElement && document.activeElement.getAttribute("data-focus-key")
        ),
        "shortcut:permissionAllow:change",
        "Cancelling recording with Escape must restore focus to the row's Change button"
      );
      await page.keyboard.press("Enter");
      await page.keyboard.press("Control+Shift+K");
      assert.equal(
        await page.evaluate(
          () => document.activeElement && document.activeElement.getAttribute("data-focus-key")
        ),
        "shortcut:permissionAllow:change",
        "Saving a shortcut must restore focus to the row's Change button"
      );

      // Step 3 -> Step 4 (Features)
      await page.click('[data-focus-key="footer:primary"]');
      await page.waitForSelector(".body.step-features h1");
      headingAudit = await runAxeAudit(page, ["heading-order"]);
      assert.deepEqual(headingAudit.violations, [], "Step 4 heading-order violations");

      // Step 4 -> Step 5 (Done)
      await page.click('[data-focus-key="footer:primary"]');
      await page.waitForSelector(".body.step-done h1");
      headingAudit = await runAxeAudit(page, ["heading-order"]);
      assert.deepEqual(headingAudit.violations, [], "Step 5 heading-order violations");
      assert.equal(
        await page.evaluate(() => document.activeElement && document.activeElement.tagName),
        "H1",
        "Step 5 transition must focus the step <h1>"
      );

      await page.close();
    } finally {
      await context.close();
    }
  });

  it("gives every Settings Shortcuts button a unique action-scoped aria-label and keeps fixed-key rows read-only", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext({
      bypassCSP: true,
      viewport: { width: 960, height: 720 },
    });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        window.settingsAPI = {
          getSnapshot: () =>
            Promise.resolve({
              prefs: {
                lang: "en",
                reducedMotion: false,
                textScale: 100,
              },
              shortcuts: {
                togglePet: "CommandOrControl+Shift+Alt+C",
                permissionAllow: "CommandOrControl+Shift+Y",
                permissionDeny: "CommandOrControl+Shift+N",
              },
              version: "1.8.0",
            }),
        };
      });
      await page.goto(`${baseUrl}/src/settings.html`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('button[role="tab"][data-value="shortcuts"]');
      await page.click('button[role="tab"][data-value="shortcuts"]');
      await page.waitForSelector(".shortcut-row");

      const rowButtons = await page.evaluate(() =>
        Array.from(document.querySelectorAll(".shortcut-row")).flatMap((row) => {
          const actionName = row.querySelector(".row-label").textContent.trim();
          return Array.from(row.querySelectorAll(".shortcut-row-control button")).map((btn) => ({
            actionName,
            text: btn.textContent.trim(),
            ariaLabel: btn.getAttribute("aria-label"),
          }));
        })
      );

      assert.ok(
        rowButtons.length >= 9,
        `Expected editable shortcut buttons, got ${rowButtons.length}`
      );
      assert.equal(
        new Set(rowButtons.map((b) => b.ariaLabel)).size,
        rowButtons.length,
        "Every Settings Shortcuts row button must have a unique aria-label"
      );
      for (const btn of rowButtons) {
        assert.equal(
          btn.ariaLabel,
          `${btn.text}: ${btn.actionName}`,
          `Expected "${btn.text}: ${btn.actionName}", got "${btn.ariaLabel}"`
        );
      }

      const fixedButtons = await page.evaluate(
        () => Array.from(document.querySelectorAll(".shortcut-row-fixed button")).length
      );
      assert.equal(fixedButtons, 0, "Fixed-key shortcut rows must not render disabled buttons");

      await page.close();
    } finally {
      await context.close();
    }
  });

  it("enforces >= 24x24px targets and row-scoped disclosure labels in Settings", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");
    const context = await browser.newContext({
      bypassCSP: true,
      viewport: { width: 1080, height: 820 },
    });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        const snapshot = {
          lang: "en",
          reducedMotion: false,
          textScale: 100,
          size: "P:9",
          soundMuted: false,
          soundVolume: 0.75,
          theme: "clawd",
          themeOverrides: {},
          permissionAutomationMode: "off",
        };
        const animCard = {
          id: "state:idle",
          slotType: "state",
          stateKey: "idle",
          triggerKind: "idle",
          label: "Idle",
          currentFile: "clawd-idle.svg",
          defaultFile: "clawd-idle.svg",
          supportsAutoReturn: true,
          supportsDuration: true,
          autoReturnMs: 3000,
          durationMs: 4000,
          suggestedDurationMs: 3000,
          transition: { in: 200, out: 150 },
          wideHitboxEnabled: true,
          wideHitboxOverridden: true,
          wideHitboxThemeDefault: false,
        };
        window.settingsAPI = {
          getSnapshot: () => Promise.resolve({ prefs: snapshot, version: "1.8.0" }),
          getTextScaleContext: () => Promise.resolve({ percent: 100, min: 80, max: 200, step: 5 }),
          getSizeContext: () => Promise.resolve({ ui: 30, synced: true, overMax: false }),
          getPreviewSoundUrl: () => Promise.resolve(null),
          getAnimationOverridesData: () =>
            Promise.resolve({
              theme: { id: "clawd", name: "Clawd" },
              assets: [],
              sections: [{ id: "idle", cards: [animCard] }],
              cards: [animCard],
              sounds: [],
            }),
          onTextScaleContextChanged: () => () => {},
          onSizeContextChanged: () => () => {},
          onChanged: () => () => {},
          command: () => Promise.resolve({ status: "ok" }),
          update: () => Promise.resolve({ status: "ok" }),
        };
      });

      await page.goto(`${baseUrl}/src/settings.html`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("#content h1", { timeout: 5000 });

      // Permissions tab: check description disclosure target hit area, row-scoped label, and conditional aria-describedby
      await page.evaluate(() => {
        window.ClawdSettingsCore.ops.selectTab("permissions");
      });
      await page.waitForSelector(".row-desc-toggle", { timeout: 5000 });

      const disclosureCheck = await page.evaluate(() => {
        const toggles = Array.from(document.querySelectorAll(".row-desc-toggle"));
        return toggles.map((btn) => {
          const rect = btn.getBoundingClientRect();
          const afterStyle = getComputedStyle(btn, "::after");
          const afterW = Math.max(parseFloat(afterStyle.minWidth) || 0, rect.width);
          const afterH = Math.max(parseFloat(afterStyle.minHeight) || 0, rect.height);
          const hitRect = {
            left: rect.left + rect.width / 2 - afterW / 2,
            right: rect.left + rect.width / 2 + afterW / 2,
            top: rect.top + rect.height / 2 - afterH / 2,
            bottom: rect.top + rect.height / 2 + afterH / 2,
          };
          const row = btn.closest(".row");
          const siblingControls = row
            ? Array.from(row.querySelectorAll("button, input, select, a, [role='switch']")).filter(
                (el) => el !== btn
              )
            : [];
          const overlapsSibling = siblingControls.some((el) => {
            const sr = el.getBoundingClientRect();
            return !(
              hitRect.right <= sr.left + 0.5 ||
              sr.right <= hitRect.left + 0.5 ||
              hitRect.bottom <= sr.top + 0.5 ||
              sr.bottom <= hitRect.top + 0.5
            );
          });
          return {
            hasHitClass: btn.classList.contains("a11y-target-hit"),
            afterW,
            afterH,
            ariaLabel: btn.getAttribute("aria-label"),
            ariaExpanded: btn.getAttribute("aria-expanded"),
            ariaDescribedBy: btn.getAttribute("aria-describedby"),
            ariaControls: btn.getAttribute("aria-controls"),
            overlapsSibling,
          };
        });
      });

      assert.ok(disclosureCheck.length >= 1, "expected at least one .row-desc-toggle");
      for (const item of disclosureCheck) {
        assert.equal(item.hasHitClass, true, ".row-desc-toggle must have .a11y-target-hit");
        assert.ok(
          item.afterW >= 24 && item.afterH >= 24,
          `hit area too small: ${item.afterW}x${item.afterH}`
        );
        assert.equal(
          item.overlapsSibling,
          false,
          "disclosure hit area must not overlap sibling controls"
        );
        assert.ok(
          item.ariaLabel && item.ariaLabel !== "Details" && item.ariaLabel.endsWith(" details"),
          `expected row-scoped aria-label, got "${item.ariaLabel}"`
        );
        assert.equal(item.ariaExpanded, "false");
        assert.equal(item.ariaDescribedBy, null, "aria-describedby must be omitted when collapsed");
      }

      // Click first disclosure to expand and verify aria-describedby sync
      await page.click(".row-desc-toggle");
      const expandedState = await page.evaluate(() => {
        const btn = document.querySelector(".row-desc-toggle");
        return {
          ariaExpanded: btn.getAttribute("aria-expanded"),
          ariaDescribedBy: btn.getAttribute("aria-describedby"),
          ariaControls: btn.getAttribute("aria-controls"),
        };
      });
      assert.equal(expandedState.ariaExpanded, "true");
      assert.ok(
        expandedState.ariaDescribedBy &&
          expandedState.ariaControls.split(/\s+/).includes(expandedState.ariaDescribedBy),
        "aria-describedby must reference the expanded description"
      );

      // Animation Overrides tab: check reset chip and timing range sliders >= 24px tall
      await page.evaluate(() => {
        const core = window.ClawdSettingsCore;
        core.runtime.animOverridesSubtab = "animations";
        core.runtime.expandedOverrideRowIds.add("state:idle");
        core.ops.selectTab("animOverrides");
      });
      await page.waitForSelector(".anim-override-reset-chip:not([hidden])", { timeout: 5000 });
      await page.waitForSelector('.anim-override-slider-row input[type="range"]', {
        timeout: 5000,
      });

      const animMetrics = await page.evaluate(() => {
        const chip = document.querySelector(".anim-override-reset-chip");
        const chipRect = chip.getBoundingClientRect();
        const sliders = Array.from(
          document.querySelectorAll('.anim-override-slider-row input[type="range"]')
        ).map((el) => {
          const r = el.getBoundingClientRect();
          return { width: r.width, height: r.height };
        });
        return {
          chipHasTargetClass: chip.classList.contains("a11y-target"),
          chipWidth: chipRect.width,
          chipHeight: chipRect.height,
          sliders,
        };
      });

      assert.equal(animMetrics.chipHasTargetClass, true, "reset chip must have .a11y-target");
      assert.ok(
        animMetrics.chipWidth >= 24 && animMetrics.chipHeight >= 24,
        `reset chip target too small: ${animMetrics.chipWidth}x${animMetrics.chipHeight}`
      );
      assert.equal(animMetrics.sliders.length, 4);
      for (const s of animMetrics.sliders) {
        assert.ok(s.height >= 24, `timing slider height too small: ${s.height}px`);
      }

      await page.close();
    } finally {
      await context.close();
    }
  });


  it("ensures resume-session-dialog.html satisfies dialog ARIA, contrast, focus-visible, text scaling, and document-level Escape", async (t) => {
    if (!browser) return t.skip("No Chromium/Chrome executable found");

    for (const colorScheme of ["light", "dark"]) {
      const context = await browser.newContext({
        bypassCSP: true,
        colorScheme,
        viewport: { width: 420, height: 216 },
      });
      try {
        const page = await context.newPage();
        await page.addInitScript(() => {
          window.__submitted = [];
          window.resumeSessionAPI = {
            async getConfig() {
              return {
                lang: "en",
                title: "Resume Session",
                hint: "Enter Session ID",
                confirmLabel: "Confirm",
                cancelLabel: "Cancel",
              };
            },
            submit(val) {
              window.__submitted.push(val);
            },
            cancel() {
              window.__submitted.push(null);
            },
          };
        });

        await page.goto(`${baseUrl}/src/resume-session-dialog.html`, {
          waitUntil: "domcontentloaded",
        });
        await page.waitForFunction(
          () => document.getElementById("confirmBtn").textContent.trim() === "Confirm"
        );

        const semantics = await page.evaluate(() => {
          const dialog = document.getElementById("dialog");
          const heading = document.getElementById("resumeTitle");
          const label = document.querySelector('label[for="sid"]');
          const input = document.getElementById("sid");
          const cancelBtn = document.getElementById("cancelBtn");
          const okBtn = document.getElementById("confirmBtn");
          return {
            title: document.title,
            lang: document.documentElement.lang,
            role: dialog.getAttribute("role"),
            ariaModal: dialog.getAttribute("aria-modal"),
            ariaLabelledby: dialog.getAttribute("aria-labelledby"),
            headingTag: heading.tagName,
            headingText: heading.textContent.trim(),
            labelText: label ? label.textContent.trim() : "",
            activeId: document.activeElement ? document.activeElement.id : null,
            cancelRect: cancelBtn.getBoundingClientRect(),
            okRect: okBtn.getBoundingClientRect(),
            inputRect: input.getBoundingClientRect(),
          };
        });

        assert.equal(semantics.title, "Resume Session");
        assert.equal(semantics.lang, "en");
        assert.equal(semantics.role, "dialog");
        assert.equal(semantics.ariaModal, "true");
        assert.equal(semantics.ariaLabelledby, "resumeTitle");
        assert.equal(semantics.headingTag, "H1");
        assert.equal(semantics.headingText, "Resume Session");
        assert.equal(semantics.labelText, "Enter Session ID");
        assert.equal(semantics.activeId, "sid", "Input #sid must receive initial focus");
        assert.ok(
          semantics.cancelRect.width >= 24 && semantics.cancelRect.height >= 24,
          `[${colorScheme}] #cancelBtn button below 24x24px minimum target`
        );
        assert.ok(
          semantics.okRect.width >= 24 && semantics.okRect.height >= 24,
          `[${colorScheme}] #confirmBtn button below 24x24px minimum target`
        );

        // Axe-core contrast and label audit in light and dark schemes
        const axeResults = await runAxeAudit(page, ["color-contrast", "label"]);
        assert.deepEqual(
          axeResults.violations.map((v) => ({
            id: v.id,
            nodes: v.nodes.map((n) => ({ html: n.html, failureSummary: n.failureSummary })),
          })),
          [],
          `[${colorScheme}] resume-session-dialog.html axe-core violations: ${JSON.stringify(axeResults.violations, null, 2)}`
        );

        // Verify :focus-visible outline and two-color ring on #sid, #cancelBtn, and #confirmBtn via keyboard Tab
        const checkFocusVisible = async (expectedId) => {
          const info = await page.evaluate(() => {
            const el = document.activeElement;
            const style = getComputedStyle(el);
            return {
              id: el ? el.id : null,
              matchesFocusVisible: el ? el.matches(":focus-visible") : false,
              outlineStyle: style.outlineStyle,
              outlineWidth: style.outlineWidth,
              boxShadow: style.boxShadow,
            };
          });
          assert.equal(info.id, expectedId, `[${colorScheme}] expected focus on #${expectedId}`);
          assert.equal(
            info.matchesFocusVisible,
            true,
            `[${colorScheme}] #${expectedId} must match :focus-visible`
          );
          assert.notEqual(
            info.outlineStyle,
            "none",
            `[${colorScheme}] #${expectedId} must have a visible outline`
          );
          assert.notEqual(
            info.outlineWidth,
            "0px",
            `[${colorScheme}] #${expectedId} outline width must be > 0px`
          );
          assert.notEqual(
            info.boxShadow,
            "none",
            `[${colorScheme}] #${expectedId} must apply inner halo box-shadow`
          );
        };

        // Initial focus is on #sid; verify focus-visible and document-level Escape from #sid
        await checkFocusVisible("sid");
        await page.keyboard.press("Escape");

        // Tab to #cancelBtn; verify focus-visible and document-level Escape from #cancelBtn
        await page.keyboard.press("Tab");
        await checkFocusVisible("cancelBtn");
        await page.keyboard.press("Escape");

        // Tab to #confirmBtn; verify focus-visible and document-level Escape from #confirmBtn
        await page.keyboard.press("Tab");
        await checkFocusVisible("confirmBtn");
        await page.keyboard.press("Escape");

        // Enter on #sid submits the input value
        await page.focus("#sid");
        await page.fill("#sid", "session-abc-123");
        await page.keyboard.press("Enter");

        const submitted = await page.evaluate(() => window.__submitted);
        assert.deepEqual(
          submitted,
          [null, null, null, "session-abc-123"],
          `[${colorScheme}] Escape from #sid/#cancelBtn/#confirmBtn must cancel and Enter on #sid must submit value`
        );

        await page.close();
      } finally {
        await context.close();
      }
    }

    // Verify zero clipping across text scales 0.8 to 2.0
    for (const scale of [0.8, 1.0, 2.0]) {
      const width = Math.round(420 * scale);
      const height = Math.ceil(216 * scale);
      const context = await browser.newContext({
        bypassCSP: true,
        viewport: { width, height },
      });
      try {
        const page = await context.newPage();
        await page.goto(`${baseUrl}/src/resume-session-dialog.html`, {
          waitUntil: "domcontentloaded",
        });
        await page.addStyleTag({
          content: `:root { zoom: ${scale} !important; --clawd-text-zoom: ${scale}; }`,
        });
        const layout = await page.evaluate(() => {
          const dialog = document.getElementById("dialog");
          const okRect = document.getElementById("confirmBtn").getBoundingClientRect();
          const labelRect = document.getElementById("resumeLabel").getBoundingClientRect();
          const dialogRect = dialog.getBoundingClientRect();
          return {
            overflowY: dialog.scrollHeight > dialog.clientHeight + 1,
            overflowX: dialog.scrollWidth > dialog.clientWidth + 1,
            okBottom: okRect.bottom,
            dialogBottom: dialogRect.bottom,
            labelTop: labelRect.top,
            dialogTop: dialogRect.top,
          };
        });
        assert.equal(layout.overflowY, false, `Dialog clipped vertically at scale ${scale}`);
        assert.equal(layout.overflowX, false, `Dialog clipped horizontally at scale ${scale}`);
        assert.ok(
          layout.okBottom <= layout.dialogBottom + 1,
          `OK button clipped at scale ${scale}`
        );
        assert.ok(layout.labelTop >= layout.dialogTop, `Label clipped at scale ${scale}`);
        await page.close();
      } finally {
        await context.close();
      }
    }
  });
});
