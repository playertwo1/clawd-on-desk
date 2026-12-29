const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const sessionHud = require("../src/session-hud");
const { TEXT_SCALE_MAX } = require("../src/text-scale");
const {
  computeSessionHudBounds,
  computeHudLayout,
  computeHudHeight,
  getHudWidth,
  getHudWidthScale,
  computeHudOuterWidth,
  evaluateBaseEligible,
  evaluateShouldShow,
  countQuotaCoins,
  pointInExpandedRect,
  computeAutoHideHotZone,
  pointInHotZone,
  constants,
  layoutHasTaggedFallback,
} = sessionHud.__test;

function mkSession(id, overrides = {}) {
  return {
    id,
    state: "working",
    headless: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("session HUD geometry", () => {
  it("uses wider HUD widths when state labels are enabled", () => {
    assert.strictEqual(
      getHudWidth(true, true),
      constants.HUD_WIDTH_LABELS - constants.HUD_LABELS_ONLY_WIDTH_TRIM
    );
    assert.strictEqual(
      getHudWidth(false, true),
      constants.HUD_WIDTH_LABELS_COMPACT - constants.HUD_LABELS_ONLY_WIDTH_TRIM
    );
    assert.strictEqual(getHudWidth(true, false), constants.HUD_WIDTH);
    assert.strictEqual(getHudWidth(false, false), constants.HUD_WIDTH_COMPACT);
    assert.strictEqual(
      getHudWidth(true, true, true),
      constants.HUD_WIDTH_LABELS + constants.HUD_CONTEXT_USAGE_WIDTH_BUMP
    );

    const result = computeSessionHudBounds({
      hitRect: { left: 10, top: 80, right: 90, bottom: 160 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
      width: constants.HUD_WIDTH_COMPACT,
    });

    assert.strictEqual(result.contentBounds.width, constants.HUD_WIDTH_COMPACT);
    assert.strictEqual(
      result.bounds.width,
      constants.HUD_WIDTH_COMPACT +
        constants.HUD_WINDOW_SHELL.left +
        constants.HUD_WINDOW_SHELL.right
    );
  });

  // A tagged fallback row appends " · <tag>" to the title and keeps that tag at
  // its intrinsic width while the folder label ellipsizes. Without extra window
  // width the label-only widths (notably hudShowElapsed=false) could not fit
  // tag + status label + pin, and the status label was pushed under the pin.
  it("widens the HUD for tagged fallback rows across every show-toggle combination", () => {
    for (const showElapsed of [true, false]) {
      for (const showStateLabels of [true, false]) {
        for (const showContextUsage of [true, false]) {
          const plain = getHudWidth(showElapsed, showStateLabels, showContextUsage, false);
          const tagged = getHudWidth(showElapsed, showStateLabels, showContextUsage, true);
          assert.strictEqual(
            tagged,
            plain + constants.HUD_TAGGED_FALLBACK_WIDTH_BUMP,
            `tagged rows must be wider for elapsed=${showElapsed} labels=${showStateLabels} context=${showContextUsage}`
          );
          assert.ok(tagged > plain, "a tagged row never gets less room than a plain one");
        }
      }
    }
  });

  // The narrowest labeled configuration is the one that regressed: state labels
  // on, elapsed and context usage off.
  it("gives the tightest labeled configuration room for a tag, a status label and the pin", () => {
    const narrowest = getHudWidth(false, true, false, true);
    assert.ok(
      narrowest >= constants.HUD_WIDTH_LABELS_COMPACT,
      "the tightest tagged width must reach the full label width"
    );
  });

  it("leaves untagged HUD widths unchanged", () => {
    assert.strictEqual(getHudWidth(true, true, false, false), getHudWidth(true, true, false));
    assert.strictEqual(getHudWidth(false, true, false, false), getHudWidth(false, true, false));
  });

  it("preserves the tagged row's CSS viewport when text grows", () => {
    const width = getHudWidth(false, true, true, true);
    for (const scale of [0.8, 1, 1.6]) {
      const outer = computeHudOuterWidth(width, scale, getHudWidthScale(scale, true));
      const shell =
        Math.round(constants.HUD_WINDOW_SHELL.left * scale) +
        Math.round(constants.HUD_WINDOW_SHELL.right * scale);
      assert.ok(
        Math.abs((outer - shell) / scale - width) <= 1,
        "large text must not squeeze the fixed tag/chip/action columns"
      );
    }
    assert.strictEqual(getHudWidthScale(1.6), 1.24, "ordinary rows retain compact width growth");
  });

  // Every session carries a displaySessionTag (the Telegram/Slack-style #tag),
  // so the width predicate must use the same untitled-local-Codex rule the
  // renderer renders the fallback row with — not bare tag presence. Otherwise
  // every HUD of every user is 56 px wider as soon as any session is visible.
  it("does not widen the HUD for titled or non-Codex sessions even though they all carry a tag", () => {
    const taggedTitledCodex = {
      agentId: "codex",
      sessionTitle: "Fix login bug",
      displayTitle: "Fix login bug",
      displayFolder: "repo",
      displaySessionTag: "2ce06946ef",
    };
    const taggedNonCodex = {
      agentId: "claude-code",
      displayTitle: "Refactor auth",
      displayFolder: "repo",
      displaySessionTag: "2ce06946ef",
    };
    const noTagAtAll = {
      agentId: "codex",
      displayTitle: "repo",
      displayFolder: "repo",
      displaySessionTag: "",
    };
    const layout = { expanded: [taggedTitledCodex, taggedNonCodex, noTagAtAll], folded: [] };
    assert.strictEqual(layoutHasTaggedFallback(layout), false);
  });

  it("widens the HUD only for an untitled local Codex Desktop chat", () => {
    const untitledDesktopChat = {
      agentId: "codex",
      hasAlias: false,
      sessionTitle: "",
      displayTitle: "repo · 2ce06946ef",
      displayFolder: "repo",
      displaySessionTag: "2ce06946ef",
    };
    const layout = { expanded: [untitledDesktopChat], folded: [] };
    assert.strictEqual(layoutHasTaggedFallback(layout), true);

    // An alias or a formal title on the same Codex session disables the
    // fallback row, so it must disable the width bump too.
    const aliased = { ...untitledDesktopChat, hasAlias: true, displayTitle: "My alias" };
    const titled = {
      ...untitledDesktopChat,
      sessionTitle: "Real title",
      displayTitle: "Real title · 2ce06946ef",
    };
    assert.strictEqual(layoutHasTaggedFallback({ expanded: [aliased], folded: [] }), false);
    assert.strictEqual(layoutHasTaggedFallback({ expanded: [titled], folded: [] }), false);

    // Folded rows count the same as expanded ones.
    assert.strictEqual(
      layoutHasTaggedFallback({ expanded: [], folded: [untitledDesktopChat] }),
      true
    );
  });

  it("positions the visible HUD card below the pet hitbox with a fixed gap", () => {
    const result = computeSessionHudBounds({
      hitRect: { left: 10, top: 80, right: 90, bottom: 160 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    });

    assert.deepStrictEqual(result.contentBounds, {
      x: 0,
      y: 160 + constants.HUD_PET_GAP,
      width: constants.HUD_WIDTH,
      height: constants.HUD_HEIGHT,
    });
    assert.deepStrictEqual(result.bounds, {
      x: -constants.HUD_WINDOW_SHELL.left,
      y: 160 + constants.HUD_PET_GAP - constants.HUD_WINDOW_SHELL.top,
      width:
        constants.HUD_WIDTH + constants.HUD_WINDOW_SHELL.left + constants.HUD_WINDOW_SHELL.right,
      height:
        constants.HUD_HEIGHT + constants.HUD_WINDOW_SHELL.top + constants.HUD_WINDOW_SHELL.bottom,
    });
    assert.strictEqual(result.flippedAbove, false);
  });

  it("keeps the visible HUD card above the pet hitbox with a fixed gap when flipped", () => {
    const result = computeSessionHudBounds({
      hitRect: { left: 320, top: 520, right: 400, bottom: 590 },
      workArea: { x: 0, y: 0, width: 800, height: 620 },
    });

    assert.strictEqual(result.flippedAbove, true);
    assert.deepStrictEqual(result.contentBounds, {
      x: 240,
      y: 520 - constants.HUD_HEIGHT - constants.HUD_PET_GAP,
      width: constants.HUD_WIDTH,
      height: constants.HUD_HEIGHT,
    });
    assert.deepStrictEqual(result.bounds, {
      x: 240 - constants.HUD_WINDOW_SHELL.left,
      y: 520 - constants.HUD_HEIGHT - constants.HUD_PET_GAP - constants.HUD_WINDOW_SHELL.top,
      width:
        constants.HUD_WIDTH + constants.HUD_WINDOW_SHELL.left + constants.HUD_WINDOW_SHELL.right,
      height:
        constants.HUD_HEIGHT + constants.HUD_WINDOW_SHELL.top + constants.HUD_WINDOW_SHELL.bottom,
    });
  });

  it("uses a stable anchor rect instead of the dynamic hitbox when available", () => {
    const result = computeSessionHudBounds({
      hitRect: { left: 260, top: 50, right: 460, bottom: 220 },
      anchorRect: { left: 100, top: 80, right: 200, bottom: 160 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    });

    assert.deepStrictEqual(result.contentBounds, {
      x: 150 - Math.round(constants.HUD_WIDTH / 2),
      y: 160 + constants.HUD_PET_GAP,
      width: constants.HUD_WIDTH,
      height: constants.HUD_HEIGHT,
    });
  });

  it("keeps the reserved offset aligned to the visible card height plus the bottom shell only", () => {
    const expected =
      constants.HUD_PET_GAP +
      constants.HUD_HEIGHT +
      constants.HUD_WINDOW_SHELL.bottom +
      constants.BUBBLE_GAP;
    assert.strictEqual(sessionHud.__test.computeHudReservedOffset(constants.HUD_HEIGHT), expected);
  });

  it("uses a bottom-heavier outer shell than the top and side edges", () => {
    assert.ok(constants.HUD_WINDOW_SHELL.bottom > constants.HUD_WINDOW_SHELL.top);
    assert.ok(constants.HUD_WINDOW_SHELL.bottom > constants.HUD_WINDOW_SHELL.left);
    assert.ok(constants.HUD_WINDOW_SHELL.bottom > constants.HUD_WINDOW_SHELL.right);
  });

  it("converts CSS px inputs to scaled DIP bounds when textScale is set", () => {
    const scale = 1.5;
    const result = computeSessionHudBounds({
      hitRect: { left: 10, top: 80, right: 90, bottom: 160 },
      workArea: { x: 0, y: 0, width: 1200, height: 900 },
      scale,
    });

    const dipWidth = Math.round(constants.HUD_WIDTH * scale);
    const dipHeight = Math.ceil(constants.HUD_HEIGHT * scale);
    const shellLeft = Math.round(constants.HUD_WINDOW_SHELL.left * scale);
    const shellRight = Math.round(constants.HUD_WINDOW_SHELL.right * scale);
    const shellTop = Math.round(constants.HUD_WINDOW_SHELL.top * scale);
    const shellBottom = Math.round(constants.HUD_WINDOW_SHELL.bottom * scale);
    const petGap = Math.round(constants.HUD_PET_GAP * scale);

    assert.deepStrictEqual(result.contentBounds, {
      x: 0,
      y: 160 + petGap,
      width: dipWidth,
      height: dipHeight,
    });
    assert.deepStrictEqual(result.bounds, {
      x: -shellLeft,
      y: 160 + petGap - shellTop,
      width: dipWidth + shellLeft + shellRight,
      height: dipHeight + shellTop + shellBottom,
    });
    assert.strictEqual(result.flippedAbove, false);
  });

  it("dampens large-text HUD width while keeping height and gaps at full scale", () => {
    const scale = 1.5;
    const widthScale = getHudWidthScale(scale);
    const width = constants.HUD_WIDTH_LABELS + constants.HUD_CONTEXT_USAGE_WIDTH_BUMP;
    const result = computeSessionHudBounds({
      hitRect: { left: 10, top: 80, right: 90, bottom: 160 },
      workArea: { x: 0, y: 0, width: 1200, height: 900 },
      width,
      scale,
      widthScale,
    });

    assert.strictEqual(widthScale, 1 + (scale - 1) * constants.HUD_WIDTH_GROWTH_RATIO);
    assert.strictEqual(result.contentBounds.width, Math.round(width * 1.2));
    assert.strictEqual(result.contentBounds.height, Math.ceil(constants.HUD_HEIGHT * scale));
    assert.strictEqual(result.contentBounds.y, 160 + Math.round(constants.HUD_PET_GAP * scale));
    assert.strictEqual(result.bounds.width, computeHudOuterWidth(width, scale, widthScale));
    assert.ok(result.bounds.width < computeHudOuterWidth(width, scale, scale));
  });

  it("treats scale 1 (and an omitted scale) as the identity", () => {
    const args = {
      hitRect: { left: 10, top: 80, right: 90, bottom: 160 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    };
    assert.deepStrictEqual(
      computeSessionHudBounds({ ...args, scale: 1 }),
      computeSessionHudBounds(args)
    );
  });

  it("clamps a garbage scale to the supported range before converting", () => {
    const result = computeSessionHudBounds({
      hitRect: { left: 10, top: 80, right: 90, bottom: 160 },
      workArea: { x: 0, y: 0, width: 1200, height: 900 },
      scale: 99,
    });
    assert.strictEqual(
      result.contentBounds.width,
      Math.round(constants.HUD_WIDTH * TEXT_SCALE_MAX)
    );
  });

  it("keeps the scaled pin corner inside the auto-hide hot zone at 150%", () => {
    // Regression: the hot zone used to be computed from UNSCALED expected
    // bounds, so at 150% the cursor "left" the zone while still visually over
    // the HUD — making the pin unreachable (HUD hid before you could click).
    const scale = 1.5;
    const widthScale = getHudWidthScale(scale);
    const hitRect = { left: 100, top: 80, right: 260, bottom: 240 };
    const workArea = { x: 0, y: 0, width: 2000, height: 1200 };
    const width = constants.HUD_WIDTH_LABELS + constants.HUD_CONTEXT_USAGE_WIDTH_BUMP; // 356

    const scaled = computeSessionHudBounds({ hitRect, workArea, width, scale, widthScale });
    const pad = Math.round(constants.HOT_ZONE_PAD * scale);
    const hotZone = computeAutoHideHotZone({
      petHitRect: hitRect,
      expectedHudContentBounds: scaled.contentBounds,
      pad,
    });

    // The pin lives near the top-right corner of the visible (scaled) HUD.
    const pinPoint = {
      x: scaled.contentBounds.x + scaled.contentBounds.width - 10,
      y: scaled.contentBounds.y + 10,
    };
    assert.strictEqual(pointInHotZone(pinPoint, hotZone), true);

    // Sanity: the OLD bug (unscaled expectation) excludes that same point.
    const unscaled = computeSessionHudBounds({ hitRect, workArea, width });
    const buggyZone = computeAutoHideHotZone({
      petHitRect: hitRect,
      expectedHudContentBounds: unscaled.contentBounds,
      pad: constants.HOT_ZONE_PAD,
    });
    assert.strictEqual(pointInHotZone(pinPoint, buggyZone), false);
  });
});

describe("session HUD layout", () => {
  it("expands sessions up to the cap without folding", () => {
    const sessions = [mkSession("a"), mkSession("b"), mkSession("c")];
    const snapshot = { sessions, orderedIds: ["a", "b", "c"] };
    const { expanded, folded, rowCount } = computeHudLayout(snapshot);
    assert.deepStrictEqual(
      expanded.map((s) => s.id),
      ["a", "b", "c"]
    );
    assert.strictEqual(folded.length, 0);
    assert.strictEqual(rowCount, 3);
  });

  it("folds sessions beyond the 5-row label cap", () => {
    const sessions = [];
    const orderedIds = [];
    for (let i = 0; i < 7; i++) {
      sessions.push(mkSession(`s${i}`));
      orderedIds.push(`s${i}`);
    }
    const { expanded, folded, rowCount } = computeHudLayout({ sessions, orderedIds });
    assert.strictEqual(expanded.length, constants.HUD_MAX_EXPANDED_ROWS_LABELS);
    assert.strictEqual(folded.length, 7 - constants.HUD_MAX_EXPANDED_ROWS_LABELS);
    assert.strictEqual(rowCount, constants.HUD_MAX_EXPANDED_ROWS_LABELS + 1);
  });

  it("folds sessions beyond the 3-row cap when state labels are hidden", () => {
    const sessions = [];
    const orderedIds = [];
    for (let i = 0; i < 5; i++) {
      sessions.push(mkSession(`s${i}`));
      orderedIds.push(`s${i}`);
    }
    const { expanded, folded, rowCount } = computeHudLayout(
      { sessions, orderedIds },
      { showStateLabels: false }
    );
    assert.strictEqual(expanded.length, constants.HUD_MAX_EXPANDED_ROWS);
    assert.strictEqual(folded.length, 5 - constants.HUD_MAX_EXPANDED_ROWS);
    assert.strictEqual(rowCount, constants.HUD_MAX_EXPANDED_ROWS + 1);
  });

  it("respects orderedIds for picking the expanded set (most recent first)", () => {
    const sessions = [
      mkSession("old"),
      mkSession("newest"),
      mkSession("middle"),
      mkSession("oldest"),
    ];
    const orderedIds = ["newest", "middle", "old", "oldest"];
    const { expanded, folded } = computeHudLayout(
      { sessions, orderedIds },
      { showStateLabels: false }
    );
    assert.deepStrictEqual(
      expanded.map((s) => s.id),
      ["newest", "middle", "old"]
    );
    assert.deepStrictEqual(
      folded.map((s) => s.id),
      ["oldest"]
    );
  });

  it("excludes headless sessions from both expanded and folded counts", () => {
    const sessions = [mkSession("visible"), mkSession("hidden", { headless: true })];
    const { expanded, folded, rowCount } = computeHudLayout({
      sessions,
      orderedIds: ["visible", "hidden"],
    });
    assert.deepStrictEqual(
      expanded.map((s) => s.id),
      ["visible"]
    );
    assert.strictEqual(folded.length, 0);
    assert.strictEqual(rowCount, 1);
  });

  it("excludes hidden sessions from both expanded and folded counts", () => {
    const sessions = [mkSession("visible"), mkSession("hidden", { hiddenFromHud: true })];
    const { expanded, folded, rowCount } = computeHudLayout({
      sessions,
      orderedIds: ["visible", "hidden"],
    });
    assert.deepStrictEqual(
      expanded.map((s) => s.id),
      ["visible"]
    );
    assert.strictEqual(folded.length, 0);
    assert.strictEqual(rowCount, 1);
  });

  it("includes done idle sessions but excludes sleeping sessions", () => {
    const sessions = [
      mkSession("working", { state: "working" }),
      mkSession("done", { state: "idle", badge: "done" }),
      mkSession("sleeping", { state: "sleeping" }),
    ];
    const { expanded, folded, rowCount } = computeHudLayout({
      sessions,
      orderedIds: ["done", "working", "sleeping"],
    });
    assert.deepStrictEqual(
      expanded.map((s) => s.id),
      ["done", "working"]
    );
    assert.strictEqual(folded.length, 0);
    assert.strictEqual(rowCount, 2);
  });

  it("excludes preference-suppressed rows from native HUD geometry and folded counts", () => {
    const sessions = [
      mkSession("visible"),
      mkSession("completed-temporary", { hudHiddenByPreference: true }),
    ];
    const layout = computeHudLayout({ sessions, orderedIds: ["completed-temporary", "visible"] });
    assert.deepStrictEqual(
      layout.expanded.map((row) => row.id),
      ["visible"]
    );
    assert.strictEqual(layout.folded.length, 0);
    assert.strictEqual(layout.rowCount, 1);
  });

  it("returns 0 rows for empty snapshot", () => {
    const { expanded, folded, rowCount } = computeHudLayout({ sessions: [] });
    assert.strictEqual(expanded.length, 0);
    assert.strictEqual(folded.length, 0);
    assert.strictEqual(rowCount, 0);
  });

  it("computeHudHeight multiplies row count by row height", () => {
    assert.strictEqual(computeHudHeight(3), constants.HUD_ROW_HEIGHT * 3 + constants.HUD_BORDER_Y);
    assert.strictEqual(computeHudHeight(0), constants.HUD_ROW_HEIGHT);
    assert.strictEqual(computeHudHeight(-1), constants.HUD_ROW_HEIGHT);
  });

  it("counts one quota coin per (source, provider) with drawable buckets", () => {
    // The HUD no longer carries a quota strip; quota lives in the pet-attached
    // ring window. countQuotaCoins drives HUD eligibility and ring sizing.
    const future = Date.now() + 3600000;
    const past = Date.now() - 60000;
    const snapshot = {
      sessions: [],
      accountQuota: [
        {
          host: "pi",
          claudeQuota: {
            group: { claudeWeekly: { usedPercent: 41, resetAt: future } },
            updatedAt: 1,
          },
        },
        {
          host: "expired",
          codexQuota: {
            group: { codexFiveHour: { usedPercent: 9, resetAt: past, expired: true } },
            updatedAt: 1,
          },
        },
      ],
    };
    // Expired buckets still draw a dimmed reset coin, so they count.
    assert.strictEqual(countQuotaCoins(snapshot, true), 2);
    assert.strictEqual(countQuotaCoins(snapshot, false), 0, "hudShowQuota off hides the ring");
  });

  it("counts Antigravity third-party-only buckets for ring eligibility", () => {
    const snapshot = {
      sessions: [],
      accountQuota: [
        {
          host: "remote",
          antigravityQuota: {
            group: { thirdPartyWeekly: { usedPercent: 52, resetAt: Date.now() + 3600000 } },
            updatedAt: 1,
          },
        },
      ],
    };
    assert.strictEqual(countQuotaCoins(snapshot, true), 1);
    assert.strictEqual(evaluateBaseEligible({ snapshot, showQuota: true }), true);
  });

  it("does not make the Orbit eligible for Dashboard-only Spark quota", () => {
    const snapshot = {
      sessions: [],
      accountQuota: [
        {
          codexSparkQuota: {
            group: {
              codexWeekly: {
                usedPercent: 7,
                resetAt: Date.now() + 3600000,
              },
            },
            updatedAt: 1,
          },
        },
      ],
    };
    assert.strictEqual(countQuotaCoins(snapshot, true), 0);
    assert.strictEqual(evaluateBaseEligible({ snapshot, showQuota: true }), false);
  });

  it("the quota ring is base-eligible independently of the Session HUD master", () => {
    const quotaOnly = {
      sessions: [],
      accountQuota: [
        {
          host: "pi",
          claudeQuota: {
            group: { claudeWeekly: { usedPercent: 41, resetAt: Date.now() + 3600000 } },
            updatedAt: 1,
          },
        },
      ],
    };
    // Quota alone reveals the ring — even with the Session HUD turned OFF
    // (check a remote's quota before starting any work there).
    assert.strictEqual(
      evaluateBaseEligible({ snapshot: quotaOnly, sessionHudEnabled: true, showQuota: true }),
      true
    );
    assert.strictEqual(
      evaluateBaseEligible({ snapshot: quotaOnly, sessionHudEnabled: false, showQuota: true }),
      true
    );
    // Quota switch off → no ring.
    assert.strictEqual(
      evaluateBaseEligible({ snapshot: quotaOnly, sessionHudEnabled: true, showQuota: false }),
      false
    );
    // Sessions with the HUD master off and no quota → nothing to show; the HUD
    // still respects its own master.
    const sessionsOnly = { sessions: [mkSession("a")], accountQuota: [] };
    assert.strictEqual(
      evaluateBaseEligible({ snapshot: sessionsOnly, sessionHudEnabled: false, showQuota: true }),
      false
    );
    assert.strictEqual(
      evaluateBaseEligible({ snapshot: sessionsOnly, sessionHudEnabled: true, showQuota: true }),
      true
    );
    assert.strictEqual(
      evaluateBaseEligible({
        snapshot: { sessions: [], accountQuota: [] },
        sessionHudEnabled: true,
        showQuota: true,
      }),
      false
    );
  });
});

describe("session HUD auto-hide helpers", () => {
  const baseSnapshot = { sessions: [mkSession("a")] };
  const baseFlags = {
    snapshot: baseSnapshot,
    sessionHudEnabled: true,
    sessionHudPinned: false,
    clickRevealed: true,
    inHotZone: false,
    now: 1000,
    visibleHoldUntil: 0,
    hideGraceMs: 500,
    petHidden: false,
    miniMode: false,
    miniTransitioning: false,
  };

  it("evaluateBaseEligible returns false for guard branches", () => {
    assert.strictEqual(evaluateBaseEligible({ ...baseFlags, snapshot: null }), false);
    assert.strictEqual(evaluateBaseEligible({ ...baseFlags, sessionHudEnabled: false }), false);
    assert.strictEqual(evaluateBaseEligible({ ...baseFlags, petHidden: true }), false);
    assert.strictEqual(evaluateBaseEligible({ ...baseFlags, miniMode: true }), false);
    assert.strictEqual(evaluateBaseEligible({ ...baseFlags, miniTransitioning: true }), false);
    assert.strictEqual(evaluateBaseEligible({ ...baseFlags, snapshot: { sessions: [] } }), false);
    assert.strictEqual(evaluateBaseEligible(baseFlags), true);
  });

  it("evaluateShouldShow hides when clickRevealed is false (default hidden state)", () => {
    const r = evaluateShouldShow({ ...baseFlags, clickRevealed: false, inHotZone: true });
    assert.strictEqual(r.show, false);
    assert.strictEqual(r.nextHoldUntil, 0);
  });

  it("evaluateShouldShow hides when revealed + unpinned + outside zone + hold expired", () => {
    const r = evaluateShouldShow({
      ...baseFlags,
      clickRevealed: true,
      sessionHudPinned: false,
      inHotZone: false,
      visibleHoldUntil: 500,
      now: 1000,
    });
    assert.strictEqual(r.show, false);
    assert.strictEqual(r.nextHoldUntil, 500);
  });

  it("evaluateShouldShow shows when pinned regardless of clickRevealed or zone", () => {
    const r = evaluateShouldShow({
      ...baseFlags,
      clickRevealed: false,
      sessionHudPinned: true,
      inHotZone: false,
    });
    assert.strictEqual(r.show, true);
  });

  it("evaluateShouldShow advances visibleHoldUntil when revealed and in hot zone", () => {
    const r = evaluateShouldShow({
      ...baseFlags,
      clickRevealed: true,
      inHotZone: true,
      now: 1000,
      visibleHoldUntil: 0,
      hideGraceMs: 500,
    });
    assert.strictEqual(r.show, true);
    assert.strictEqual(r.nextHoldUntil, 1500);
  });

  it("evaluateShouldShow keeps HUD visible during hold-grace window after revealed", () => {
    const r = evaluateShouldShow({
      ...baseFlags,
      clickRevealed: true,
      inHotZone: false,
      now: 1200,
      visibleHoldUntil: 1500,
    });
    assert.strictEqual(r.show, true);
  });

  it("evaluateShouldShow hides once now >= visibleHoldUntil in revealed state", () => {
    const r = evaluateShouldShow({
      ...baseFlags,
      clickRevealed: true,
      inHotZone: false,
      now: 1500,
      visibleHoldUntil: 1500,
    });
    assert.strictEqual(r.show, false);
  });

  it("evaluateShouldShow honors base guards even when revealed", () => {
    const r = evaluateShouldShow({
      ...baseFlags,
      clickRevealed: true,
      petHidden: true,
      inHotZone: true,
    });
    assert.strictEqual(r.show, false);
  });

  it("pointInExpandedRect respects pad on all sides", () => {
    const rect = { left: 10, top: 10, right: 30, bottom: 30 };
    assert.strictEqual(pointInExpandedRect({ x: 20, y: 20 }, rect, 0), true);
    assert.strictEqual(pointInExpandedRect({ x: 5, y: 20 }, rect, 0), false);
    assert.strictEqual(pointInExpandedRect({ x: 5, y: 20 }, rect, 8), true);
    assert.strictEqual(pointInExpandedRect({ x: -5, y: 20 }, rect, 8), false);
    assert.strictEqual(pointInExpandedRect(null, rect, 0), false);
    assert.strictEqual(pointInExpandedRect({ x: 0, y: 0 }, null, 0), false);
  });

  it("computeAutoHideHotZone collects pet + expected HUD bounds, skips invalid", () => {
    const z1 = computeAutoHideHotZone({
      petHitRect: { left: 0, top: 0, right: 80, bottom: 80 },
      expectedHudContentBounds: { x: 0, y: 90, width: 240, height: 28 },
      pad: 24,
    });
    assert.strictEqual(z1.rects.length, 2);
    assert.strictEqual(z1.pad, 24);

    const z2 = computeAutoHideHotZone({
      petHitRect: { left: 0, top: 0, right: 80, bottom: 80 },
      expectedHudContentBounds: null,
      pad: 24,
    });
    assert.strictEqual(z2.rects.length, 1);

    const z3 = computeAutoHideHotZone({
      petHitRect: null,
      expectedHudContentBounds: null,
      pad: 24,
    });
    assert.strictEqual(z3.rects.length, 0);
  });

  it("pointInHotZone treats union of expanded rects", () => {
    const zone = computeAutoHideHotZone({
      petHitRect: { left: 0, top: 0, right: 80, bottom: 80 },
      expectedHudContentBounds: { x: 0, y: 100, width: 240, height: 28 },
      pad: 24,
    });
    assert.strictEqual(pointInHotZone({ x: 40, y: 40 }, zone), true); // pet
    assert.strictEqual(pointInHotZone({ x: 100, y: 110 }, zone), true); // hud
    assert.strictEqual(pointInHotZone({ x: 40, y: 90 }, zone), true); // gap covered by pad expansion
    assert.strictEqual(pointInHotZone({ x: 500, y: 500 }, zone), false);
  });
});

describe("session HUD v5 three-state runtime contracts (source-level)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "session-hud.js"), "utf8");

  it("revealFromPet seeds visibleHoldUntil with HIDE_GRACE_MS (HIGH 3 fix)", () => {
    // Inside revealFromPet, after setting clickRevealed, must seed hold.
    const revealFn = src.match(/function revealFromPet\(\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(revealFn, "revealFromPet function missing");
    assert.ok(
      /visibleHoldUntil\s*=\s*Date\.now\(\)\s*\+\s*HIDE_GRACE_MS/.test(revealFn[0]),
      "revealFromPet must seed visibleHoldUntil = Date.now() + HIDE_GRACE_MS"
    );
    assert.ok(
      /clickRevealed\s*=\s*true/.test(revealFn[0]),
      "revealFromPet must set clickRevealed=true"
    );
  });

  it("handlePinnedChanged(false) reads real hudWindow.isVisible(), NOT shouldShow() (HIGH 2 fix)", () => {
    const pinFn = src.match(/function handlePinnedChanged\([\s\S]*?\n  \}/);
    assert.ok(pinFn, "handlePinnedChanged function missing");
    // Must read real window visibility — router has already mirrored
    // sessionHudPinned=false, so calling shouldShow() would return false.
    assert.ok(
      /hudWindow\.isVisible\(\)/.test(pinFn[0]),
      "handlePinnedChanged must read hudWindow.isVisible() for unpin transition"
    );
    assert.ok(
      !/wasVisible\s*=\s*shouldShow\(/.test(pinFn[0]),
      "handlePinnedChanged must NOT rely on shouldShow() to detect visibility"
    );
  });

  it("syncSessionHud entry clears clickRevealed when baseEligible drops (HIGH 1 stale defense)", () => {
    const syncFn = src.match(/function syncSessionHud\([\s\S]*?\n  \}/);
    assert.ok(syncFn, "syncSessionHud function missing");
    assert.ok(
      /if\s*\(!baseEligible\(snapshot\)\)\s*\{[\s\S]{0,80}clearReveal\(\)/.test(syncFn[0]),
      "syncSessionHud must clearReveal() when !baseEligible(snapshot)"
    );
  });

  it("isAutoHidePollingNeeded gates on clickRevealed only (no hover-mode regression)", () => {
    const pollFn = src.match(/function isAutoHidePollingNeeded\(\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(pollFn, "isAutoHidePollingNeeded function missing");
    assert.ok(
      /return\s+clickRevealed\s*===\s*true/.test(pollFn[0]),
      "polling must require clickRevealed (not autoHide)"
    );
    assert.ok(
      !/sessionHudAutoHide/.test(pollFn[0]),
      "polling must NOT reference removed sessionHudAutoHide"
    );
  });

  it("exposes v5 three-state API surface", () => {
    assert.ok(
      /revealFromPet,\s*\n\s*handlePinnedChanged,\s*\n\s*clearReveal/.test(src),
      "module return must expose revealFromPet/handlePinnedChanged/clearReveal"
    );
  });

  it("exposes a ring-only reposition path for post-bubble avoidance", () => {
    assert.match(src, /function repositionQuotaRing\(\)/);
    assert.match(src, /repositionSessionHud,\s*\n\s*repositionQuotaRing,/);
  });

  it("snapshot to renderer no longer includes hudAutoHide", () => {
    assert.ok(!/hudAutoHide:/.test(src), "session-hud must not send hudAutoHide in snapshot");
  });

  it("sends only the supported quota display modes to the ring renderer", () => {
    assert.match(
      src,
      /displayMode:\s*ctx\.quotaRingDisplayMode === "remaining" \? "remaining" : "used"/
    );
  });

  it("wires the persisted quota display mode through main's runtime mirror", () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    assert.match(
      mainSrc,
      /let quotaRingDisplayMode = _settingsController\.get\("quotaRingDisplayMode"\)/
    );
    assert.match(mainSrc, /get quotaRingDisplayMode\(\) \{ return quotaRingDisplayMode; \}/);
    assert.match(mainSrc, /quotaRingDisplayMode: \(v\) => \{ quotaRingDisplayMode = v; \}/);
  });

  it("does not create or manage a quota hover-card window", () => {
    assert.doesNotMatch(src, /quotaTooltip|quota-tooltip|preload-quota-tooltip/);
  });

  it("feeds visible permission and update bubble bounds into Orbit avoidance", () => {
    const collectFn = src.match(/function collectRingAvoidRects\([\s\S]*?\n  \}/);
    assert.ok(collectFn, "collectRingAvoidRects function missing");
    assert.match(collectFn[0], /ctx\.getPermissionBubbleBounds\(\)/);
    assert.match(collectFn[0], /ctx\.getUpdateBubbleWindow\(\)/);
    assert.match(
      src,
      /computeRingBounds\([\s\S]{0,160}collectRingAvoidRects\(/,
      "visible Orbit placement must use all floating-surface avoid rects"
    );
  });

  it("destroys hidden HUD and quota-ring windows independently in low power idle mode", () => {
    assert.ok(
      /const\s+HIDDEN_WINDOW_DESTROY_MS\s*=\s*30000/.test(src),
      "session-hud should define a hidden-window destroy delay"
    );
    assert.ok(
      /function scheduleHiddenDestroy\(kind\)\s*\{[\s\S]*?if\s*\(!ctx\.lowPowerIdleMode\)\s*return;/.test(
        src
      ),
      "hidden-window destroy must be gated behind low power idle mode"
    );
    assert.ok(
      /const hiddenDestroyTimers = \{ hud: null, ring: null \}/.test(src),
      "HUD and ring must not cancel each other's hidden cleanup"
    );
    assert.ok(
      /function scheduleHiddenDestroy\(kind\)\s*\{[\s\S]*?current\.destroy\(\)/.test(src),
      "hidden cleanup must eventually destroy the selected BrowserWindow"
    );
    assert.ok(
      /function hideSessionHud\(\)\s*\{[\s\S]*?scheduleHiddenDestroy\("hud"\)/.test(src),
      "hiding the HUD should schedule hidden-window cleanup"
    );
    assert.ok(
      /function hideQuotaRing\(\)\s*\{[\s\S]*?scheduleHiddenDestroy\("ring"\)/.test(src),
      "hiding a ring-only UI should schedule its own renderer cleanup"
    );
    assert.ok(
      /function showSessionHud\(win\)\s*\{[\s\S]*?cancelHiddenDestroy\("hud"\)/.test(src),
      "showing the HUD should cancel hidden-window cleanup"
    );
    assert.ok(
      /function showQuotaRing\(win\)\s*\{[\s\S]*?cancelHiddenDestroy\("ring"\)/.test(src),
      "showing the ring should cancel only the ring cleanup"
    );
  });
});

describe("quota ring selection eligibility", () => {
  it("honors manual selections and legacy hidden providers in auto-hide eligibility", () => {
    const snapshot = {
      sessions: [],
      accountQuota: [
        {
          codexQuota: { group: { codexWeekly: { usedPercent: 10 } } },
        },
      ],
    };
    const flags = {
      snapshot,
      sessionHudEnabled: false,
      showQuota: true,
      clickRevealed: true,
      inHotZone: true,
      now: 1,
    };
    assert.strictEqual(evaluateBaseEligible({ ...flags, shownQuotaProviders: [] }), false);
    assert.strictEqual(evaluateShouldShow({ ...flags, shownQuotaProviders: [] }).show, false);
    assert.strictEqual(
      evaluateShouldShow({ ...flags, hiddenQuotaProviders: ["codexQuota"] }).show,
      false
    );
    assert.strictEqual(
      evaluateShouldShow({
        ...flags,
        hiddenQuotaProviders: ["codexQuota"],
        shownQuotaProviders: ["codexQuota"],
      }).show,
      true
    );
  });
  it("passes manual selections through the runtime mirror and renderer payload", () => {
    const hud = fs.readFileSync(path.join(__dirname, "..", "src", "session-hud.js"), "utf8");
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    assert.match(
      main,
      /let quotaRingShownProviders = _settingsController\.get\("quotaRingShownProviders"\)/
    );
    assert.match(main, /get quotaRingShownProviders\(\) \{ return quotaRingShownProviders; \}/);
    assert.match(
      main,
      /quotaRingShownProviders: \(v\) => \{ quotaRingShownProviders = Array\.isArray\(v\) \? v : null; \}/
    );
    assert.match(
      hud,
      /shownQuotaProviders: Array\.isArray\(ctx\.quotaRingShownProviders\) \? ctx\.quotaRingShownProviders : null/
    );
  });
});

describe("HUD snapshot gating and keyed DOM reconciliation", () => {
  it("hudSnapshotSignature ignores quota ticks, hidden sessions, and non-HUD fields", () => {
    const base = {
      sessions: [
        mkSession("s1", {
          displayTitle: "Alpha",
          badge: "running",
          updatedAt: 1000,
          assistantLastOutput: "first",
        }),
        mkSession("hidden-1", {
          displayTitle: "Hidden",
          hiddenFromHud: true,
          updatedAt: 1000,
        }),
      ],
      orderedIds: ["s1", "hidden-1"],
      accountQuota: [{ claudeQuota: { usedPercent: 10 } }],
      hudShowStateLabels: true,
      hudShowElapsed: true,
      hudShowStateElapsed: false,
      hudShowContextUsage: true,
      hudShowQuota: true,
      hudPinned: false,
    };

    const quotaTickAndHiddenChange = {
      ...base,
      sessions: [
        { ...base.sessions[0], assistantLastOutput: "second output chunk" },
        { ...base.sessions[1], displayTitle: "Hidden changed", updatedAt: 2000 },
      ],
      accountQuota: [{ claudeQuota: { usedPercent: 45 } }],
    };

    assert.strictEqual(
      sessionHud.__test.hudSnapshotSignature(base),
      sessionHud.__test.hudSnapshotSignature(quotaTickAndHiddenChange),
      "quota ticks, hidden session changes, and non-HUD fields must not change HUD signature"
    );

    const visibleTitleChange = {
      ...base,
      sessions: [{ ...base.sessions[0], displayTitle: "Alpha updated" }, base.sessions[1]],
    };
    assert.notStrictEqual(
      sessionHud.__test.hudSnapshotSignature(base),
      sessionHud.__test.hudSnapshotSignature(visibleTitleChange),
      "visible session title changes must invalidate HUD signature"
    );

    const pinFlagChange = { ...base, hudPinned: true };
    assert.notStrictEqual(
      sessionHud.__test.hudSnapshotSignature(base),
      sessionHud.__test.hudSnapshotSignature(pinFlagChange),
      "HUD flag changes must invalidate HUD signature"
    );
  });

  it("reconciles expanded rows in place and keeps DOM node identity across snapshots", async () => {
    const vm = require("node:vm");
    const focusUnavailableSrc = fs.readFileSync(
      path.join(__dirname, "..", "src", "session-focus-unavailable.js"),
      "utf8"
    );
    const taggedFallbackSrc = fs.readFileSync(
      path.join(__dirname, "..", "src", "session-hud-tagged-fallback.js"),
      "utf8"
    );
    const rendererSrc = fs.readFileSync(
      path.join(__dirname, "..", "src", "session-hud-renderer.js"),
      "utf8"
    );

    let createdElements = 0;
    class FakeElement {
      constructor(tagName) {
        this.tagName = tagName;
        this.children = [];
        this.parentNode = null;
        this.attrs = new Map();
        this.listeners = new Map();
        this.dataset = {};
        this.style = {};
        this.className = "";
        this.textContent = "";
        this.innerHTML = "";
        this.title = "";
        this.disabled = false;
        this.classList = {
          add: (...names) => {
            const set = new Set(this.className ? this.className.split(/\s+/) : []);
            for (const n of names) set.add(n);
            this.className = Array.from(set).join(" ");
          },
          remove: (...names) => {
            const set = new Set(this.className ? this.className.split(/\s+/) : []);
            for (const n of names) set.delete(n);
            this.className = Array.from(set).join(" ");
          },
          contains: (n) => (this.className ? this.className.split(/\s+/).includes(n) : false),
        };
      }
      get firstChild() {
        return this.children[0] || null;
      }
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
      }
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      replaceChild(next, prev) {
        const idx = this.children.indexOf(prev);
        if (idx >= 0) {
          if (next.parentNode) next.parentNode.removeChild(next);
          prev.parentNode = null;
          next.parentNode = this;
          this.children[idx] = next;
        }
        return prev;
      }
      insertBefore(node, ref) {
        if (node.parentNode) node.parentNode.removeChild(node);
        node.parentNode = this;
        if (!ref) {
          this.children.push(node);
          return node;
        }
        const idx = this.children.indexOf(ref);
        if (idx < 0) this.children.push(node);
        else this.children.splice(idx, 0, node);
        return node;
      }
      replaceChildren(...nodes) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        for (const n of nodes) this.appendChild(n);
      }
      setAttribute(k, v) {
        this.attrs.set(k, String(v));
      }
      getAttribute(k) {
        return this.attrs.has(k) ? this.attrs.get(k) : null;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      click() {
        for (const fn of this.listeners.get("click") || []) {
          fn({ stopPropagation() {} });
        }
      }
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      }
      querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
          for (const c of node.children) {
            if (selector === "[data-focus-key]" && c.attrs.has("data-focus-key")) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
    }

    const hudEl = new FakeElement("div");
    let onSnapshotCb = null;
    const pinnedCalls = [];
    const sandbox = {
      console,
      Date,
      Math,
      Number,
      String,
      Array,
      Set,
      Map,
      JSON,
      Promise,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      document: {
        activeElement: null,
        documentElement: { lang: "en" },
        getElementById: (id) => (id === "hud" ? hudEl : null),
        createElement: (tag) => {
          createdElements += 1;
          return new FakeElement(tag);
        },
        querySelectorAll: () => [],
      },
      window: {
        sessionHudAPI: {
          onLangChange: () => {},
          onSessionSnapshot: (cb) => {
            onSnapshotCb = cb;
          },
          getI18n: async () => ({ lang: "en", translations: {} }),
          setPinned: (next) => pinnedCalls.push(next),
          focusSession: () => {},
          openDashboard: () => {},
          ackCompletion: async () => {},
          openSessionFolder: async () => ({ status: "ok" }),
        },
      },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "..", "src", "document-lang.js"), "utf8"),
      sandbox
    );
    vm.runInContext(focusUnavailableSrc, sandbox);
    vm.runInContext(taggedFallbackSrc, sandbox);
    vm.runInContext(rendererSrc, sandbox);
    // Wait for init() promise microtasks
    await new Promise((r) => setImmediate(r));

    const snap1 = {
      sessions: [
        mkSession("a", {
          displayTitle: "Alpha",
          badge: "running",
          updatedAt: 1000,
          canFocus: true,
        }),
        mkSession("b", { displayTitle: "Beta", badge: "running", updatedAt: 1000, canFocus: true }),
      ],
      orderedIds: ["a", "b"],
      hudPinned: false,
    };
    onSnapshotCb(snap1);

    const rowA1 = hudEl.children[0];
    const rowB1 = hudEl.children[1];
    const pinBtn1 = hudEl.children[2];
    const afterFirstRenderCount = createdElements;

    // Burst of 20 snapshots where only session "b" changes — session "a" and pin
    // button must retain identical DOM node references and allocate far fewer nodes.
    for (let i = 1; i <= 20; i += 1) {
      onSnapshotCb({
        ...snap1,
        sessions: [snap1.sessions[0], { ...snap1.sessions[1], displayTitle: `Beta ${i}` }],
      });
    }

    assert.strictEqual(hudEl.children[0], rowA1, "unchanged row A must keep its DOM node");
    assert.notStrictEqual(hudEl.children[1], rowB1, "changed row B must update");
    assert.strictEqual(hudEl.children[2], pinBtn1, "unchanged pin button must keep its DOM node");

    // Reorder [b, a] without changing either row's content: zero new elements!
    const beforeReorder = createdElements;
    const rowB20 = hudEl.children[1];
    onSnapshotCb({
      ...snap1,
      sessions: [snap1.sessions[0], { ...snap1.sessions[1], displayTitle: "Beta 20" }],
      orderedIds: ["b", "a"],
    });
    assert.strictEqual(
      createdElements,
      beforeReorder,
      "reordering unchanged rows allocates 0 DOM nodes"
    );
    assert.strictEqual(hudEl.children[0], rowB20);
    assert.strictEqual(hudEl.children[1], rowA1);

    // Pin toggle updates button in place and reads live snapshot.hudPinned on click
    onSnapshotCb({
      ...snap1,
      sessions: [snap1.sessions[0], { ...snap1.sessions[1], displayTitle: "Beta 20" }],
      orderedIds: ["b", "a"],
      hudPinned: true,
    });
    assert.strictEqual(hudEl.children[2], pinBtn1, "pin button updates in place");
    pinBtn1.click();
    assert.deepStrictEqual(pinnedCalls, [false], "reused pin button reads live snapshot.hudPinned");

    // Burst allocation check: 20 updates of 1 row should allocate far less than rebuilding both rows + pin
    assert.ok(
      createdElements - afterFirstRenderCount < afterFirstRenderCount * 12,
      "reconciling 1 changed row per burst must allocate fewer DOM nodes than full rebuilds"
    );
  });
});

describe("quota ring snapshot deduplication", () => {
  it("ringSnapshotSignature deduplicates identical payloads and detects ring-relevant field changes", () => {
    const base = {
      accountQuota: [
        {
          sourceKey: "local",
          claudeQuota: {
            lastSeenAt: 1000,
            group: {
              claudeFiveHour: { usedPercent: 25, resetAt: 5000, windowMinutes: 300 },
              claudeWeekly: { usedPercent: 40, resetAt: 9000, windowMinutes: 10080 },
            },
          },
        },
      ],
      quotaAgentIcons: {
        claudeQuota: "data:image/png;base64,AAA",
        codexQuota: "data:image/png;base64,BBB",
      },
      displayMode: "used",
      hiddenQuotaProviders: ["kimiQuota"],
      shownQuotaProviders: ["claudeQuota", "codexQuota"],
      side: "left",
    };

    const identicalWithExtraFields = {
      ...base,
      quotaAgentIcons: {
        codexQuota: "data:image/png;base64,BBB",
        claudeQuota: "data:image/png;base64,AAA",
      },
      sessions: [mkSession("s1")],
      hudPinned: true,
    };
    assert.strictEqual(
      sessionHud.__test.ringSnapshotSignature(base),
      sessionHud.__test.ringSnapshotSignature(identicalWithExtraFields),
      "identical ring payloads (even with different icon key order or non-ring fields) must match"
    );

    const changedQuota = {
      ...base,
      accountQuota: [
        {
          ...base.accountQuota[0],
          claudeQuota: {
            ...base.accountQuota[0].claudeQuota,
            group: {
              ...base.accountQuota[0].claudeQuota.group,
              claudeFiveHour: { usedPercent: 26, resetAt: 5000, windowMinutes: 300 },
            },
          },
        },
      ],
    };
    assert.notStrictEqual(
      sessionHud.__test.ringSnapshotSignature(base),
      sessionHud.__test.ringSnapshotSignature(changedQuota),
      "accountQuota changes must invalidate ring signature"
    );

    const changedIcons = {
      ...base,
      quotaAgentIcons: { ...base.quotaAgentIcons, claudeQuota: "data:image/png;base64,CCC" },
    };
    assert.notStrictEqual(
      sessionHud.__test.ringSnapshotSignature(base),
      sessionHud.__test.ringSnapshotSignature(changedIcons),
      "quotaAgentIcons changes must invalidate ring signature"
    );

    assert.notStrictEqual(
      sessionHud.__test.ringSnapshotSignature(base),
      sessionHud.__test.ringSnapshotSignature({ ...base, displayMode: "remaining" }),
      "displayMode changes must invalidate ring signature"
    );

    assert.notStrictEqual(
      sessionHud.__test.ringSnapshotSignature(base),
      sessionHud.__test.ringSnapshotSignature({ ...base, hiddenQuotaProviders: [] }),
      "hiddenQuotaProviders changes must invalidate ring signature"
    );

    assert.notStrictEqual(
      sessionHud.__test.ringSnapshotSignature(base),
      sessionHud.__test.ringSnapshotSignature({ ...base, shownQuotaProviders: null }),
      "shownQuotaProviders changes must invalidate ring signature"
    );

    assert.notStrictEqual(
      sessionHud.__test.ringSnapshotSignature(base),
      sessionHud.__test.ringSnapshotSignature({ ...base, side: "right" }),
      "side changes must invalidate ring signature"
    );
  });

  it("sendRingSnapshot deduplicates unchanged broadcasts and resets signature after window close and recreation", () => {
    const Module = require("node:module");
    const sentRingPayloads = [];
    const createdWindows = [];

    class FakeBrowserWindow {
      constructor() {
        this._visible = false;
        this._destroyed = false;
        this._events = new Map();
        this._wcEvents = new Map();
        this.webContents = {
          isDestroyed: () => this._destroyed,
          once: (ev, fn) => {
            this._wcEvents.set(ev, fn);
          },
          send: (channel, payload) => {
            if (channel === "quota-ring:snapshot") sentRingPayloads.push(payload);
          },
          setZoomFactor() {},
        };
        createdWindows.push(this);
      }
      loadFile() {}
      isDestroyed() {
        return this._destroyed;
      }
      isVisible() {
        return this._visible;
      }
      showInactive() {
        this._visible = true;
      }
      hide() {
        this._visible = false;
      }
      setBounds() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      on(ev, fn) {
        this._events.set(ev, fn);
      }
      destroy() {
        this._destroyed = true;
        const cb = this._events.get("closed");
        if (cb) cb();
      }
      emitDidFinishLoad() {
        const cb = this._wcEvents.get("did-finish-load");
        if (cb) cb();
      }
    }

    const origLoad = Module._load;
    const sessionHudPath = require.resolve("../src/session-hud");
    const prevCached = require.cache[sessionHudPath];
    Module._load = function (request, _parent, _isMain) {
      if (request === "electron") {
        return {
          BrowserWindow: FakeBrowserWindow,
          screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
        };
      }
      return origLoad.apply(this, arguments);
    };

    try {
      delete require.cache[sessionHudPath];
      const initSessionHud = require("../src/session-hud");
      const baseSnapshot = {
        sessions: [],
        groups: [],
        orderedIds: [],
        menuOrderedIds: [],
        accountQuota: [
          {
            sourceKey: "local",
            claudeQuota: {
              lastSeenAt: 1000,
              group: {
                claudeFiveHour: { usedPercent: 25, resetAt: 5000, windowMinutes: 300 },
              },
            },
          },
        ],
        quotaAgentIcons: { claudeQuota: "data:image/png;base64,AAA" },
      };

      let currentDisplayMode = "used";
      const hud = initSessionHud({
        win: { isDestroyed: () => false },
        sessionHudEnabled: false,
        sessionHudPinned: true,
        sessionHudShowQuota: true,
        petHidden: false,
        get quotaRingDisplayMode() {
          return currentDisplayMode;
        },
        quotaRingHiddenProviders: [],
        quotaRingShownProviders: null,
        getSessionSnapshot: () => baseSnapshot,
        getPetWindowBounds: () => ({ x: 200, y: 200, width: 120, height: 120 }),
        getHitRectScreen: () => ({ left: 200, top: 200, right: 320, bottom: 320 }),
        getNearestWorkArea: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      });

      hud.broadcastSessionSnapshot(baseSnapshot);
      const firstWin = hud.getQuotaRingWindow();
      assert.ok(firstWin, "ring window should be created");
      firstWin.emitDidFinishLoad();
      assert.strictEqual(sentRingPayloads.length, 1, "initial load sends 1 ring snapshot");

      // Repeated unchanged broadcasts (e.g. session events with identical quota) send 0 redundant IPCs.
      for (let i = 0; i < 10; i++) {
        hud.broadcastSessionSnapshot({
          ...baseSnapshot,
          sessions: [mkSession(`s-${i}`)],
        });
      }
      assert.strictEqual(
        sentRingPayloads.length,
        1,
        "unchanged quota broadcasts must not send redundant quota-ring:snapshot IPC"
      );

      // Display mode change invalidates signature and sends once.
      currentDisplayMode = "remaining";
      hud.broadcastSessionSnapshot(baseSnapshot);
      assert.strictEqual(sentRingPayloads.length, 2, "displayMode change sends new ring snapshot");
      hud.broadcastSessionSnapshot(baseSnapshot);
      assert.strictEqual(
        sentRingPayloads.length,
        2,
        "repeated remaining broadcast is deduplicated"
      );

      // Close/destroy ring window (e.g. after HIDDEN_WINDOW_DESTROY_MS) and recreate it:
      // lastSentRingSignature must reset so the recreated window receives its initial snapshot.
      firstWin.destroy();
      assert.strictEqual(hud.getQuotaRingWindow(), null);
      hud.broadcastSessionSnapshot(baseSnapshot);
      const recreatedWin = hud.getQuotaRingWindow();
      assert.ok(recreatedWin && recreatedWin !== firstWin, "ring window should be recreated");
      recreatedWin.emitDidFinishLoad();
      assert.strictEqual(
        sentRingPayloads.length,
        3,
        "recreated ring window must receive initial snapshot immediately after load"
      );

      hud.cleanup();
    } finally {
      Module._load = origLoad;
      if (prevCached) require.cache[sessionHudPath] = prevCached;
      else delete require.cache[sessionHudPath];
    }
  });
});
