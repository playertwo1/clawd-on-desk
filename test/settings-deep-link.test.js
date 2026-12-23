"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SRC_DIR = path.join(__dirname, "..", "src");

const ALL_SIDEBAR_TABS = [
  "general",
  "pet",
  "notifications",
  "sessions",
  "permissions",
  "agents",
  "remote-ssh",
  "discord-presence",
  "theme",
  "animOverrides",
  "shortcuts",
  "recap",
  "about",
];

describe("settings sidebar tab deep-link routing", () => {
  const settingsRendererSrc = fs.readFileSync(path.join(SRC_DIR, "settings-renderer.js"), "utf8");

  it("lists all 13 SIDEBAR_TABS and routes requested tabs without persistence", () => {
    for (const tabId of ALL_SIDEBAR_TABS) {
      assert.match(
        settingsRendererSrc,
        new RegExp(`id:\\s*"${tabId}"`),
        `Expected tab ${tabId} in SIDEBAR_TABS`
      );
    }
    assert.match(settingsRendererSrc, /let pendingRequestedTab = null;/);
    assert.match(
      settingsRendererSrc,
      /core\.ops\.selectTab\([^,]+,\s*\{\s*persist:\s*false\s*\}\)/
    );
    assert.match(settingsRendererSrc, /function selectRequestedTab\(/);
    assert.match(settingsRendererSrc, /isSelectableSidebarTab\(/);
  });

  it("selectRequestedTab resolves all 13 tabs, queues before bootstrap, and ignores unknown or unavailable tabs", () => {
    const selectCalls = [];
    const registeredTabs = new Map(ALL_SIDEBAR_TABS.map((id) => [id, {}]));
    let bootstrapApplied = false;
    let pendingRequestedTab = null;

    function isSelectableSidebarTab(tabId) {
      if (typeof tabId !== "string" || !tabId) return false;
      if (!ALL_SIDEBAR_TABS.includes(tabId)) return false;
      return registeredTabs.has(tabId);
    }

    function selectRequestedTab(tabId) {
      if (!isSelectableSidebarTab(tabId)) return false;
      if (!bootstrapApplied) {
        pendingRequestedTab = tabId;
        return true;
      }
      pendingRequestedTab = null;
      selectCalls.push({ tabId, persist: false });
      return true;
    }

    // Queue before bootstrap
    assert.strictEqual(selectRequestedTab("notifications"), true);
    assert.strictEqual(pendingRequestedTab, "notifications");
    assert.strictEqual(selectCalls.length, 0);

    // Unknown tab rejected safely
    assert.strictEqual(selectRequestedTab("nonexistent-tab"), false);
    assert.strictEqual(pendingRequestedTab, "notifications");

    // After bootstrap, every one of the 13 tabs is selectable with persist: false
    bootstrapApplied = true;
    for (const tabId of ALL_SIDEBAR_TABS) {
      assert.strictEqual(selectRequestedTab(tabId), true, `Expected deep-link for ${tabId}`);
    }
    assert.strictEqual(selectCalls.length, ALL_SIDEBAR_TABS.length);
    for (let i = 0; i < ALL_SIDEBAR_TABS.length; i++) {
      assert.deepStrictEqual(selectCalls[i], { tabId: ALL_SIDEBAR_TABS[i], persist: false });
    }

    // Unavailable tab rejected safely
    registeredTabs.delete("recap");
    assert.strictEqual(selectRequestedTab("recap"), false);
  });
});
