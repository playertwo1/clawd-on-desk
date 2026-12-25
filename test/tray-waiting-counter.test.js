"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");

const prefs = require("../src/prefs");
const { createTranslator, SUPPORTED_LANGS } = require("../src/i18n");
const { resolveSessionIdentity } = require("../src/session-key");
const themeLoader = require("../src/theme-loader");
const {
  TRAY_PIXEL_SIZE,
  formatWaitingCounterLabel,
  renderWaitingIconRgba,
  encodeRgbaPng,
  createTrayWaitingIcon,
} = require("../src/tray-flash-icon");
const {
  isSessionWaitingForUser,
  countWaitingSessions,
  formatTrayWaitingTooltip,
  createTrayWaitingCoordinator,
} = require("../src/tray-waiting-counter");

themeLoader.init(path.join(__dirname, "..", "src"));
const defaultTheme = themeLoader.loadTheme("clawd");

function makeNativeImageMock() {
  const calls = { createdPaths: [], createdBuffers: [], resizes: [] };
  function makeImage(tag) {
    return {
      tag,
      template: false,
      isEmpty: () => false,
      setTemplateImage(value) {
        this.template = value;
      },
      resize(size) {
        calls.resizes.push(size);
        return { ...this, size };
      },
    };
  }
  return {
    calls,
    createFromPath(p) {
      calls.createdPaths.push(p);
      return makeImage({ type: "path", path: p });
    },
    createFromBuffer(buf) {
      calls.createdBuffers.push(buf);
      return makeImage({ type: "buffer", bytes: buf.length, buf });
    },
  };
}

function makeTrayMock() {
  const history = { images: [], tooltips: [], titles: [] };
  return {
    history,
    lastImage: null,
    lastTooltip: null,
    lastTitle: null,
    setImage(img) {
      this.lastImage = img;
      history.images.push(img);
    },
    setToolTip(tip) {
      this.lastTooltip = tip;
      history.tooltips.push(tip);
    },
    setTitle(title) {
      this.lastTitle = title;
      history.titles.push(title);
    },
  };
}

function decodePngHeader(buf) {
  assert.strictEqual(buf.readUInt32BE(0), 0x89504e47, "valid PNG signature");
  const ihdrLen = buf.readUInt32BE(8);
  assert.strictEqual(buf.toString("ascii", 12, 16), "IHDR");
  assert.strictEqual(ihdrLen, 13);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  return { width, height, bitDepth, colorType };
}

function makeSimulatedState({ pendingPermissions = [], onBroadcast } = {}) {
  return require("../src/state")({
    lang: "en",
    theme: defaultTheme,
    t: (key) => key,
    doNotDisturb: false,
    miniTransitioning: false,
    miniMode: false,
    mouseOverPet: false,
    idlePaused: false,
    forceEyeResend: false,
    mouseStillSince: Date.now(),
    miniSleepPeeked: false,
    playSound: () => {},
    sendToRenderer: () => {},
    syncHitWin: () => {},
    sendToHitWin: () => {},
    miniPeekIn: () => {},
    miniPeekOut: () => {},
    buildContextMenu: () => {},
    buildTrayMenu: () => {},
    pendingPermissions,
    resolvePermissionEntry: () => {},
    dismissPermissionsForDnd: () => {},
    focusTerminalWindow: () => {},
    processKill: () => true,
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    broadcastSessionSnapshot: (snapshot) => {
      if (typeof onBroadcast === "function") onBroadcast(snapshot);
    },
  });
}

describe("tray waiting counter icon generator", () => {
  it("formats 1..9 literally and caps > 9 as 9+", () => {
    assert.strictEqual(formatWaitingCounterLabel(0), "");
    assert.strictEqual(formatWaitingCounterLabel(-2), "");
    assert.strictEqual(formatWaitingCounterLabel(1), "1");
    assert.strictEqual(formatWaitingCounterLabel(9), "9");
    assert.strictEqual(formatWaitingCounterLabel(10), "9+");
    assert.strictEqual(formatWaitingCounterLabel(42), "9+");
  });

  it("renders distinct 32x32 orange badge PNGs on Windows/Linux and uses Template on macOS", () => {
    const winNative = makeNativeImageMock();
    const icon1 = createTrayWaitingIcon({
      nativeImage: winNative,
      platform: "win32",
      count: 1,
      templatePath: "/assets/tray-iconTemplate.png",
      iconPath: "/assets/icon.png",
    });
    const icon9Plus = createTrayWaitingIcon({
      nativeImage: winNative,
      platform: "linux",
      count: 12,
      templatePath: "/assets/tray-iconTemplate.png",
      iconPath: "/assets/icon.png",
    });

    assert.ok(icon1);
    assert.ok(icon9Plus);
    assert.strictEqual(winNative.calls.createdBuffers.length, 2);
    const png1 = winNative.calls.createdBuffers[0];
    const png9Plus = winNative.calls.createdBuffers[1];
    assert.deepStrictEqual(decodePngHeader(png1), {
      width: TRAY_PIXEL_SIZE,
      height: TRAY_PIXEL_SIZE,
      bitDepth: 8,
      colorType: 6,
    });
    assert.deepStrictEqual(decodePngHeader(png9Plus), {
      width: TRAY_PIXEL_SIZE,
      height: TRAY_PIXEL_SIZE,
      bitDepth: 8,
      colorType: 6,
    });
    assert.notStrictEqual(Buffer.compare(png1, png9Plus), 0);

    // Check orange fill and white digit pixels exist in the RGBA buffer
    const rgba2 = renderWaitingIconRgba(2, TRAY_PIXEL_SIZE);
    let orangePixels = 0;
    let whitePixels = 0;
    for (let i = 0; i < rgba2.length; i += 4) {
      const [r, g, b, a] = [rgba2[i], rgba2[i + 1], rgba2[i + 2], rgba2[i + 3]];
      if (a === 255 && r === 230 && g === 100 && b === 36) orangePixels += 1;
      if (a === 255 && r === 255 && g === 255 && b === 255) whitePixels += 1;
    }
    assert.ok(orangePixels > 200, "should paint orange badge pixels");
    assert.ok(whitePixels > 30, "should paint white digit pixels");

    // Zero count yields null
    assert.strictEqual(
      createTrayWaitingIcon({
        nativeImage: winNative,
        platform: "win32",
        count: 0,
        templatePath: "/assets/tray-iconTemplate.png",
        iconPath: "/assets/icon.png",
      }),
      null
    );

    // macOS uses template image without resize
    const macNative = makeNativeImageMock();
    const macIcon = createTrayWaitingIcon({
      nativeImage: macNative,
      platform: "darwin",
      count: 3,
      templatePath: "/assets/tray-iconTemplate.png",
      iconPath: "/assets/icon.png",
    });
    assert.strictEqual(macIcon.template, true);
    assert.deepStrictEqual(macNative.calls.createdPaths, ["/assets/tray-iconTemplate.png"]);
    assert.deepStrictEqual(macNative.calls.resizes, []);

    // Roundtrip encodeRgbaPng sanity with zlib
    const pngBuf = encodeRgbaPng(4, 4, Buffer.alloc(4 * 4 * 4, 255));
    assert.strictEqual(decodePngHeader(pngBuf).width, 4);
    assert.ok(zlib.inflateSync(pngBuf.subarray(33 + 8, pngBuf.length - 12 - 4)).length > 0);
  });
});

describe("waiting session counter & dedupe", () => {
  it("counts waiting sessions accurately and ignores headless, sleeping, hidden, and plain completed sessions", () => {
    const snapshot = {
      sessions: [
        { id: "s1", state: "idle", pendingAttention: true, headless: false },
        { id: "s2", state: "notification", headless: false },
        { id: "s3", state: "working", hasPendingPermission: true, headless: false },
        {
          id: "s4",
          state: "idle",
          badge: "idle",
          lastEvent: { rawEvent: "Notification" },
          headless: false,
        },
        // Excluded:
        { id: "s5-headless", state: "notification", pendingAttention: true, headless: true },
        {
          id: "s6-done",
          state: "idle",
          badge: "done",
          lastEvent: { rawEvent: "Stop" },
          headless: false,
        },
        { id: "s7-sleeping", state: "sleeping", pendingAttention: true, headless: false },
        { id: "s8-hidden", state: "notification", hiddenFromHud: true, headless: false },
        // Duplicate ID of s1 must not double-count:
        { id: "s1", state: "idle", pendingAttention: true, headless: false },
      ],
    };

    assert.strictEqual(isSessionWaitingForUser(snapshot.sessions[0]), true);
    assert.strictEqual(isSessionWaitingForUser(snapshot.sessions[4]), false);
    assert.strictEqual(isSessionWaitingForUser(snapshot.sessions[5]), false);
    assert.strictEqual(countWaitingSessions(snapshot), 4);
  });

  it("translates waiting tooltips across all supported languages", () => {
    for (const lang of SUPPORTED_LANGS) {
      const t = createTranslator(() => lang);
      const one = formatTrayWaitingTooltip({ count: 1, t });
      const many = formatTrayWaitingTooltip({ count: 3, t });
      assert.ok(one && one !== "trayWaitingTooltipOne", `${lang} singular`);
      assert.ok(many && many !== "trayWaitingTooltipMany" && many.includes("3"), `${lang} plural`);
    }
  });
});

describe("tray waiting coordinator transitions, flash coexistence, and simulated state events", () => {
  it("reflects waiting <-> working <-> ended transitions and does not duplicate agents on restart", () => {
    const nativeImage = makeNativeImageMock();
    const tray = makeTrayMock();
    let enabled = true;
    let flashing = false;
    let flashHighlight = false;
    const t = createTranslator(() => "pt-BR");

    const coordinator = createTrayWaitingCoordinator({
      getTray: () => tray,
      isEnabled: () => enabled,
      isFlashing: () => flashing,
      isFlashHighlight: () => flashHighlight,
      getFlashIcon: () => ({ tag: "flash" }),
      getNormalIcon: () => ({ tag: "normal" }),
      nativeImage,
      platform: "win32",
      paths: { templatePath: "/t.png", iconPath: "/i.png" },
      t,
      defaultTooltip: "Clawd Desktop Pet",
    });

    const pendingPermissions = [];
    const state = makeSimulatedState({
      pendingPermissions,
      onBroadcast: (snapshot) => coordinator.sync({ snapshot }),
    });

    // 1. Session A starts working -> count 0, normal icon
    state.updateSession("sess-a", "thinking", "UserPromptSubmit", {
      agentId: "claude-code",
      cwd: "C:/repo/a",
    });
    assert.strictEqual(coordinator.getWaitingCount(), 0);
    assert.strictEqual(tray.lastImage.tag, "normal");
    assert.strictEqual(tray.lastTooltip, "Clawd Desktop Pet");

    // 2. Session A asks permission -> count 1, orange waiting icon, localized tooltip
    pendingPermissions.push({
      sessionId: "sess-a",
      agentId: "claude-code",
      toolName: "Bash",
    });
    state.emitSessionSnapshot();
    assert.strictEqual(coordinator.getWaitingCount(), 1);
    assert.strictEqual(tray.lastImage.tag.type, "buffer");
    assert.strictEqual(tray.lastTooltip, "1 agente esperando sua resposta");

    // 3. Session B gets a Claude Desktop turn-ask card -> count 2
    state.updateSession("sess-b", "idle", "Stop", {
      agentId: "claude-code",
      cwd: "C:/repo/b",
    });
    pendingPermissions.push({
      sessionId: "sess-b",
      agentId: "claude-code",
      isClaudeTurnAskNotify: true,
    });
    state.emitSessionSnapshot();
    assert.strictEqual(coordinator.getWaitingCount(), 2);
    assert.strictEqual(tray.lastTooltip, "2 agentes esperando sua resposta");

    // Completion flash starts while 2 sessions are waiting -> counter takes priority
    flashing = true;
    flashHighlight = true;
    assert.strictEqual(coordinator.shouldOverrideFlash(), true);
    coordinator.sync();
    assert.strictEqual(tray.lastImage.tag.type, "buffer");

    // 4. Session A answered -> transitions back to working -> count 1
    pendingPermissions.shift();
    state.updateSession("sess-a", "working", "PostToolUse", {
      agentId: "claude-code",
      toolName: "Bash",
    });
    assert.strictEqual(coordinator.getWaitingCount(), 1);
    assert.strictEqual(tray.lastTooltip, "1 agente esperando sua resposta");

    // 5. Session B ends (question answered + SessionEnd) -> count 0, resumes flash / returns to normal
    pendingPermissions.length = 0;
    state.updateSession("sess-b", "idle", "SessionEnd", { agentId: "claude-code" });
    assert.strictEqual(coordinator.getWaitingCount(), 0);
    assert.strictEqual(coordinator.shouldOverrideFlash(), false);
    assert.strictEqual(tray.lastImage.tag, "flash");
    flashing = false;
    coordinator.sync();
    assert.strictEqual(tray.lastImage.tag, "normal");
    assert.strictEqual(tray.lastTooltip, "Clawd Desktop Pet");

    // 6. Simulated app restart: fresh state + lease recovery + re-emitted event for same sessionId
    const restartedPending = [];
    const restartedState = makeSimulatedState({
      pendingPermissions: restartedPending,
      onBroadcast: (snapshot) => coordinator.sync({ snapshot }),
    });
    const oldEventAt = Date.now() - 120_000;
    const restored = restartedState.restoreSessionFromLease({
      sessionId: "sess-restart-1",
      agentId: "claude-code",
      active: true,
      state: "thinking",
      eventAt: oldEventAt,
      validUntil: null,
      pid: process.pid,
      cwd: "C:/repo/restart",
    });
    assert.strictEqual(restored, true);
    // Duplicate restore call for same session must be rejected
    assert.strictEqual(
      restartedState.restoreSessionFromLease({
        sessionId: "sess-restart-1",
        agentId: "claude-code",
        active: true,
        state: "thinking",
        eventAt: oldEventAt,
        validUntil: null,
        pid: process.pid,
        cwd: "C:/repo/restart",
      }),
      false
    );

    // Subsequent live event for the restored session updates in place, no duplicate
    const canonicalRestartId = resolveSessionIdentity("sess-restart-1", "local").sessionId;
    restartedPending.push({
      sessionId: canonicalRestartId,
      agentId: "claude-code",
      toolName: "Edit",
    });
    restartedState.updateSession(canonicalRestartId, "working", "PreToolUse", {
      agentId: "claude-code",
      rawSessionId: "sess-restart-1",
    });
    const restartedSnapshot = restartedState.buildSessionSnapshot();
    assert.strictEqual(
      restartedSnapshot.sessions.filter((s) => s.rawSessionId === "sess-restart-1").length,
      1
    );
    assert.strictEqual(coordinator.getWaitingCount(), 1);
    state.cleanup();
    restartedState.cleanup();

    // 7. Turning feature off resets tray back to normal even with waiting sessions
    enabled = false;
    coordinator.sync();
    assert.strictEqual(coordinator.getWaitingCount(), 0);
    assert.strictEqual(tray.lastImage.tag, "normal");
  });

  it("handles hidden tray (showTray=false) without drawing or throwing and sets macOS title", () => {
    const nativeImage = makeNativeImageMock();
    const coordinatorNoTray = createTrayWaitingCoordinator({
      getTray: () => null,
      isEnabled: () => true,
      nativeImage,
      platform: "win32",
      paths: { templatePath: "/t.png", iconPath: "/i.png" },
    });
    const res = coordinatorNoTray.sync({
      snapshot: { sessions: [{ id: "s1", state: "notification", headless: false }] },
    });
    assert.deepStrictEqual(res, { count: 1, applied: false });

    const macTray = makeTrayMock();
    const macCoord = createTrayWaitingCoordinator({
      getTray: () => macTray,
      isEnabled: () => true,
      nativeImage,
      platform: "darwin",
      paths: { templatePath: "/t.png", iconPath: "/i.png" },
      t: createTranslator(() => "en"),
    });
    macCoord.sync({
      snapshot: { sessions: [{ id: "s1", state: "notification", headless: false }] },
    });
    assert.strictEqual(macTray.lastTitle, "1");
    macCoord.sync({ snapshot: { sessions: [] } });
    assert.strictEqual(macTray.lastTitle, "");
  });
});

describe("stateEnteredAt tracking & prefs defaults", () => {
  it("updates stateEnteredAt only when effective state changes and resets restored sessions to restore time", async () => {
    const pendingPermissions = [];
    const state = makeSimulatedState({ pendingPermissions });
    const oldEventAt = Date.now() - 600_000;

    state.restoreSessionFromLease({
      sessionId: "restored-1",
      agentId: "claude-code",
      active: true,
      state: "thinking",
      eventAt: oldEventAt,
      validUntil: null,
      pid: process.pid,
      cwd: "C:/repo/r",
    });

    const canonicalRestoredId = resolveSessionIdentity("restored-1", "local").sessionId;
    const snap1 = state.buildSessionSnapshot();
    const entry1 = snap1.sessions.find((s) => s.id === canonicalRestoredId);
    assert.ok(
      entry1.stateEnteredAt > oldEventAt + 500_000,
      "restored session timer starts at restore time"
    );

    await new Promise((r) => setTimeout(r, 20));
    // Heartbeat / same state update must not reset stateEnteredAt
    state.updateSession(canonicalRestoredId, "thinking", "UserPromptSubmit", {
      agentId: "claude-code",
      rawSessionId: "restored-1",
    });
    const snap2 = state.buildSessionSnapshot();
    const entry2 = snap2.sessions.find((s) => s.id === canonicalRestoredId);
    assert.strictEqual(entry2.stateEnteredAt, entry1.stateEnteredAt);

    await new Promise((r) => setTimeout(r, 20));
    // Transition to working updates stateEnteredAt
    state.updateSession(canonicalRestoredId, "working", "PreToolUse", {
      agentId: "claude-code",
      rawSessionId: "restored-1",
    });
    const snap3 = state.buildSessionSnapshot();
    const entry3 = snap3.sessions.find((s) => s.id === canonicalRestoredId);
    assert.ok(entry3.stateEnteredAt > entry2.stateEnteredAt);
    state.cleanup();
  });

  it("defaults trayWaitingCounterEnabled and sessionHudShowStateElapsed off without altering sessionHudShowElapsed", () => {
    const defaults = prefs.getDefaults();
    assert.strictEqual(defaults.trayWaitingCounterEnabled, false);
    assert.strictEqual(defaults.sessionHudShowStateElapsed, false);
    assert.strictEqual(defaults.sessionHudShowElapsed, false);

    const validated = prefs.validate({
      trayWaitingCounterEnabled: "yes",
      sessionHudShowStateElapsed: 1,
    });
    assert.strictEqual(validated.trayWaitingCounterEnabled, false);
    assert.strictEqual(validated.sessionHudShowStateElapsed, false);

    // Upgrade from older schema keeps new preferences off
    const migrated = prefs.migrate({ version: 20 });
    const upgraded = prefs.validate(migrated);
    assert.strictEqual(upgraded.trayWaitingCounterEnabled, false);
    assert.strictEqual(upgraded.sessionHudShowStateElapsed, false);
  });
});

describe("HUD & Dashboard state elapsed rendering", () => {
  function makeMockDom() {
    function makeEl(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        title: "",
        children: [],
        dataset: {},
        style: {},
        attributes: {},
        classList: {
          add(...names) {
            const set = new Set(el.className.split(/\s+/).filter(Boolean));
            for (const n of names) set.add(n);
            el.className = [...set].join(" ");
          },
          contains(name) {
            return el.className.split(/\s+/).filter(Boolean).includes(name);
          },
        },
        appendChild(child) {
          el.children.push(child);
          return child;
        },
        append(...nodes) {
          el.children.push(...nodes);
        },
        replaceChildren(...nodes) {
          el.children = [...nodes];
        },
        addEventListener() {},
        setAttribute(k, v) {
          el.attributes[k] = v;
        },
      };
      return el;
    }
    const hudEl = makeEl("div");
    return {
      hudEl,
      document: {
        createElement: (tag) => makeEl(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        getElementById: (id) => (id === "hud" ? hudEl : makeEl("div")),
        querySelectorAll: () => [],
      },
    };
  }

  it("renders state duration alongside HUD state chip only when hudShowStateElapsed is enabled", () => {
    const hudSource = fs.readFileSync(
      path.join(__dirname, "..", "src", "session-hud-renderer.js"),
      "utf8"
    );
    const dom = makeMockDom();
    let onSnapshot = null;
    const context = {
      globalThis: {
        ClawdSessionFocusUnavailable: {
          canOfferLocalFolder: () => false,
          focusUnavailableReasonKey: () => null,
        },
        ClawdSessionHudTaggedFallback: { taggedFallbackTag: () => null },
      },
      document: dom.document,
      window: {
        sessionHudAPI: {
          onLangChange: () => {},
          onSessionSnapshot: (cb) => {
            onSnapshot = cb;
          },
          getI18n: async () => ({ lang: "en", translations: { sessionThinking: "Thinking" } }),
          setPinned: () => {},
        },
      },
      setInterval: () => 0,
      setTimeout,
      clearTimeout,
    };
    const docLangSource = fs.readFileSync(
      path.join(__dirname, "..", "src", "document-lang.js"),
      "utf8"
    );
    vm.runInNewContext(docLangSource, context);
    vm.runInNewContext(hudSource, context);

    const now = Date.now();
    const session = {
      id: "s1",
      agentId: "claude-code",
      state: "thinking",
      badge: "running",
      displayTitle: "proj",
      updatedAt: now - 5000,
      stateEnteredAt: now - 80_000,
    };

    onSnapshot({
      sessions: [session],
      orderedIds: ["s1"],
      hudShowStateLabels: true,
      hudShowElapsed: false,
      hudShowStateElapsed: false,
    });
    const chipOff = JSON.stringify(dom.hudEl.children);
    assert.ok(chipOff.includes("Thinking"));
    assert.ok(!chipOff.includes("1m20s"));

    onSnapshot({
      sessions: [session],
      orderedIds: ["s1"],
      hudShowStateLabels: true,
      hudShowElapsed: false,
      hudShowStateElapsed: true,
    });
    const chipOn = JSON.stringify(dom.hudEl.children);
    assert.ok(chipOn.includes("Thinking 1m20s"), `expected state timer in HUD: ${chipOn}`);
  });
});
