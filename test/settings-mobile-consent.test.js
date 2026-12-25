"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const i18nContext = {};
i18nContext.globalThis = i18nContext;
vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, "..", "src", "settings-i18n.js"), "utf8"),
  i18nContext,
  { filename: "settings-i18n.js" }
);
test("all language packs define permissionAutomationCancel", () => {
  for (const [locale, dictionary] of Object.entries(i18nContext.ClawdSettingsI18n.STRINGS)) {
    assert.ok(
      Object.hasOwn(dictionary, "permissionAutomationCancel"),
      `${locale} should define permissionAutomationCancel`
    );
  }
});

class FakeElement {
  constructor() {
    this.children = [];
    this.parentNode = null;
    this.className = "";
    this._innerHTML = "";
    this.textContent = "";
    this._attributes = new Map();
    this._connected = true;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  set innerHTML(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._innerHTML = value;
  }
  get innerHTML() {
    return this._innerHTML || "";
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const result = [];
    for (const child of this.children) {
      const matches = selector.startsWith(".")
        ? child.className.split(" ").includes(selector.slice(1))
        : selector === "#" + child.id;
      if (matches) result.push(child);
      result.push(...child.querySelectorAll(selector));
    }
    return result;
  }
  addEventListener(name, listener) {
    if (name === "click") this.click = listener;
  }
  setAttribute(name, value) {
    this._attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this._attributes.has(name) ? this._attributes.get(name) : null;
  }
  removeAttribute(name) {
    this._attributes.delete(name);
  }
  get isConnected() {
    return this._connected;
  }
  classList = {
    add() {},
    remove() {},
    toggle() {},
    contains() {
      return false;
    },
  };
}

test("mobile consent surfaces token-reset phase failure in the command error", async () => {
  const switchConfigs = new Map();
  let connectionInfoReads = 0;
  const settingsAPI = {
    command: async (_name, payload) => ({
      status: "error",
      message: "disk full",
      tokenReset: payload.resetAccess === true,
      rePairRequired: payload.resetAccess === true,
    }),
    getMobileConnectionInfo: async () => {
      connectionInfoReads++;
      return {
        status: "ok",
        port: 23334,
        pairCode: "ABCD1234",
        pairExpiresAt: 123456,
        lanIp: "192.0.2.10",
        pairUrl: `http://192.0.2.10:23334/mobile/?pair=ABCD1234`,
      };
    },
  };
  const context = vm.createContext({
    console,
    Promise,
    setTimeout: () => 1,
    clearTimeout() {},
    navigator: {},
    document: { createElement: () => new FakeElement() },
    window: { settingsAPI },
  });
  context.globalThis = context;
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "settings-tab-mobile.js"),
    "utf8"
  );
  vm.runInContext(source, context, { filename: "settings-tab-mobile.js" });

  const strings = {
    ...i18nContext.ClawdSettingsI18n.STRINGS.en,
    mobilePermissionTokenResetFailure: "TOKEN RESET — RE-PAIR. ",
  };
  const core = {
    runtime: {},
    state: { snapshot: { mobilePreviewEnabled: true, mobilePermissionPreviewEnabled: false } },
    helpers: {
      t: (key) => strings[key] || key,
      escapeHtml: (value) => String(value),
      buildSwitchRow(rowConfig) {
        switchConfigs.set(rowConfig.key, rowConfig);
        return new FakeElement();
      },
      attachDescriptionDisclosure: (row) => row,
      buildDetailGroup: (_label, rows) => {
        const group = new FakeElement();
        for (const row of rows) group.appendChild(row);
        return group;
      },
      buildButton: () => new FakeElement(),
      setButtonState: () => {},
      buildStatusLine: () => ({ element: new FakeElement(), setStatus() {} }),
      showSettingsDialog: async () => "reset",
    },
  };
  context.ClawdSettingsTabMobile.init(core);
  context.ClawdSettingsTabMobile.renderChannelBody(new FakeElement());
  await Promise.resolve();
  assert.strictEqual(connectionInfoReads, 1);

  const config = switchConfigs.get("mobilePermissionPreviewEnabled");
  assert.ok(config, "permission child switch should be rendered");
  const result = await config.onToggle({ nextRaw: true });
  assert.strictEqual(result.status, "error");
  assert.strictEqual(result.tokenReset, true);
  assert.match(result.message, /TOKEN RESET — RE-PAIR/);
  assert.match(result.message, /disk full/);
  await Promise.resolve();
  assert.strictEqual(connectionInfoReads, 2, "reset failure must refresh stale pairing data");
});

for (const enabling of [false, true]) {
  test(`partial reset UI distinguishes ${enabling ? "enable preview" : "standalone reset"} and leaves preference unchanged`, async () => {
    const buttons = new Map(),
      configs = new Map(),
      dialogs = [],
      timers = [];
    const strings = i18nContext.ClawdSettingsI18n.STRINGS.zh;
    const result = { status: "error", message: "disk full", partialReset: true };
    let reads = 0,
      refreshes = 0;
    const snapshot = { mobilePreviewEnabled: true, mobilePermissionPreviewEnabled: !enabling };
    const context = vm.createContext({
      Promise,
      Date,
      console,
      navigator: {},
      document: { createElement: () => new FakeElement(), visibilityState: "visible" },
      setTimeout(fn, delay) {
        timers.push({ fn, delay });
        return timers.length;
      },
      clearTimeout() {},
      window: {
        settingsAPI: {
          resetMobileAccess: async () => result,
          refreshMobilePairCode: async () => {
            refreshes++;
            return { status: "error", message: "refresh failed" };
          },
          command: async () => result,
          getMobileConnectionInfo: async () => {
            reads++;
            return {
              status: "ok",
              port: 23334,
              lanIp: "192.0.2.1",
              pairCode: "ABCD1234",
              pairExpiresAt: 123456,
              pairUrl: "http://192.0.2.1:23334/mobile/?pair=ABCD1234",
            };
          },
        },
      },
    });
    context.globalThis = context;
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8"),
      context
    );
    context.ClawdSettingsTabMobile.init({
      state: { snapshot },
      helpers: {
        t: (key) => strings[key],
        buildSwitchRow(config) {
          configs.set(config.key, config);
          return new FakeElement();
        },
        attachDescriptionDisclosure() {},
        buildDetailGroup(_label, rows) {
          const el = new FakeElement();
          for (const r of rows) el.appendChild(r);
          return el;
        },
        buildButton(config) {
          const el = new FakeElement();
          el.addEventListener = (_name, fn) => {
            el.click = fn;
          };
          buttons.set(config.labelKey, el);
          return el;
        },
        showSettingsDialog: async (config) => {
          dialogs.push(config);
          return "reset";
        },
        showSettingsConfirmModal: async (config) => {
          dialogs.push(config);
          return "reset";
        },
      },
    });
    context.ClawdSettingsTabMobile.renderChannelBody(new FakeElement());
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(reads, 1, "info without token must be ready");
    assert.ok(buttons.has("mobileRefreshPairCode"));
    assert.equal(buttons.has("mobileRegenerate"), false);
    if (enabling) {
      const feedback = await configs
        .get("mobilePermissionPreviewEnabled")
        .onToggle({ nextRaw: true });
      assert.equal(feedback.partialReset, true);
      assert.match(feedback.message, /权限预览没有开启/);
    } else {
      buttons.get("mobileReset").click();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(dialogs.at(-1).title, strings.mobileReset);
      assert.equal(dialogs.at(-1).detail, strings.mobilePartialResetFailure);
      assert.doesNotMatch(dialogs.at(-1).detail, /权限预览没有开启/);
    }
    assert.equal(snapshot.mobilePermissionPreviewEnabled, !enabling);
    buttons.get("mobileRefreshPairCode").click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(refreshes, 1);
    assert.equal(dialogs.at(-1).title, strings.mobileRefreshPairCode);
    assert.equal(dialogs.at(-1).detail, "refresh failed");
    const beforePoll = reads;
    timers.find((timer) => timer.delay === 5000).fn();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(reads, beforePoll + 1);
  });
}

test("all language packs define pairing and partial-reset messages", () => {
  for (const [locale, strings] of Object.entries(i18nContext.ClawdSettingsI18n.STRINGS)) {
    for (const key of [
      "mobileRefreshPairCode",
      "mobileConnPairCode",
      "mobileConnPairExpires",
      "mobileConnQrHint",
      "mobilePartialResetFailure",
      "mobilePermissionPartialResetFailure",
      "mobileDismiss",
    ]) {
      assert.equal(typeof strings[key], "string", `${locale}.${key}`);
      assert.ok(strings[key]);
    }
  }
});

test("connection info renders the pair QR block and degrades to text-only without it", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 41"></svg>';
  const baseInfo = {
    status: "ok",
    port: 23334,
    lanIp: "192.0.2.1",
    pairCode: "ABCD1234",
    pairExpiresAt: 123456,
    pairUrl: "http://192.0.2.1:23334/mobile/?pair=ABCD1234",
  };
  const strings = i18nContext.ClawdSettingsI18n.STRINGS.en;

  for (const [expected, info] of [
    [true, { ...baseInfo, pairQrSvg: svg }],
    [false, baseInfo],
    [false, { ...baseInfo, pairQrSvg: "javascript:alert(1)" }],
  ]) {
    const context = vm.createContext({
      Promise,
      console,
      navigator: {},
      document: { createElement: () => new FakeElement(), visibilityState: "visible" },
      setTimeout() {
        return 1;
      },
      clearTimeout() {},
      window: {
        settingsAPI: {
          getMobileConnectionInfo: async () => info,
          getMobileDevices: async () => ({ status: "ok", devices: [], legacyActive: false }),
        },
      },
    });
    context.globalThis = context;
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8"),
      context
    );
    context.ClawdSettingsTabMobile.init({
      state: { snapshot: { mobilePreviewEnabled: true } },
      helpers: {
        t: (key) => strings[key] || key,
        buildSwitchRow: () => new FakeElement(),
        attachDescriptionDisclosure() {},
        buildDetailGroup(_label, rows) {
          const el = new FakeElement();
          for (const r of rows) el.appendChild(r);
          return el;
        },
        buildButton: () => new FakeElement(),
        showSettingsDialog: async () => "cancel",
      },
    });
    const body = new FakeElement();
    context.ClawdSettingsTabMobile.renderChannelBody(body);
    await flushMobileUi();

    const qrBlock = body.querySelectorAll(".mobile-pair-qr")[0] || null;
    assert.equal(!!qrBlock, expected, `expected qr block: ${expected}`);
    if (qrBlock) {
      const holder = qrBlock.querySelectorAll(".mobile-pair-qr-holder")[0];
      assert.ok(
        holder && holder.innerHTML.startsWith("<svg"),
        "qr holder must embed the main-process SVG"
      );
      const hint = qrBlock.querySelectorAll(".mobile-pair-qr-hint")[0];
      assert.equal(hint && hint.textContent, strings.mobileConnQrHint);
    }
  }
});

test("the revoke-old-token confirmation names the reset button of its own language", () => {
  for (const [locale, strings] of Object.entries(i18nContext.ClawdSettingsI18n.STRINGS)) {
    assert.ok(strings.mobileRevokeLegacyConfirm.includes(strings.mobileReset), locale);
  }
});

const DEVICE = {
  id: "d_0123456789abcdef",
  name: "iPhone · Safari",
  origin: "pair",
  state: "pending",
  createdAt: 1000000,
  lastSeenAt: 1000000,
  currentIssuedAt: null,
};

function textOf(element) {
  return [element.textContent, ...element.children.map(textOf)].join(" ");
}

async function flushMobileUi() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

function mobileDevicesHarness({
  devices = [DEVICE],
  legacyActive = false,
  enabled = true,
  lang = "zh",
} = {}) {
  const strings = i18nContext.ClawdSettingsI18n.STRINGS[lang];
  const timers = new Map();
  const dialogs = [];
  const choices = [];
  const revoked = [];
  let timerId = 0;
  let now = 1060000;
  let reads = 0;
  let legacyRevokes = 0;
  let deviceResult = { status: "ok", mayHoldLegacy: false };
  let legacyResult = { status: "ok" };
  let data = { status: "ok", devices, legacyActive };
  const document = { createElement: () => new FakeElement(), visibilityState: "visible" };
  const api = {
    getMobileConnectionInfo: async () => ({
      status: "ok",
      port: 23334,
      lanIp: "192.0.2.1",
      pairCode: "ABCD1234",
    }),
    getMobileDevices: async () => {
      reads++;
      return data;
    },
    revokeMobileDevice: async (id) => {
      revoked.push(id);
      if (deviceResult.status === "ok")
        data = { ...data, devices: data.devices.filter((device) => device.id !== id) };
      return deviceResult;
    },
    revokeMobileLegacy: async () => {
      legacyRevokes++;
      if (legacyResult.status === "ok" || legacyResult.partialRevoke)
        data = { ...data, legacyActive: false };
      return legacyResult;
    },
    resetMobileAccess: async () => {
      data = { status: "ok", devices: [], legacyActive: false };
      return { status: "ok" };
    },
  };
  class UiDate extends Date {
    static now() {
      return now;
    }
  }
  const context = vm.createContext({
    console,
    Promise,
    Intl,
    Date: UiDate,
    navigator: {},
    document,
    setTimeout(fn, delay) {
      timers.set(++timerId, { fn, delay });
      return timerId;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    window: { settingsAPI: api },
  });
  context.globalThis = context;
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8"),
    context
  );
  const state = { snapshot: { mobilePreviewEnabled: enabled, lang } };
  context.ClawdSettingsTabMobile.init({
    state,
    helpers: {
      t: (key) => strings[key] || key,
      buildSwitchRow: () => new FakeElement(),
      attachDescriptionDisclosure() {},
      buildDetailGroup(label, rows) {
        const group = new FakeElement();
        group.textContent = label;
        for (const row of rows) group.appendChild(row);
        return group;
      },
      buildButton(config) {
        const button = new FakeElement();
        button.textContent = strings[config.labelKey];
        button.className = config.className || "";
        button.labelKey = config.labelKey;
        return button;
      },
      showSettingsConfirmModal: async (config) => {
        dialogs.push(config);
        return "reset";
      },
      showSettingsDialog: async (config) => {
        dialogs.push(config);
        return choices.shift() || "cancel";
      },
    },
  });
  const body = new FakeElement();
  context.ClawdSettingsTabMobile.renderChannelBody(body);
  return {
    body,
    dialogs,
    choices,
    revoked,
    document,
    state,
    strings,
    api,
    reads: () => reads,
    legacyRevokes: () => legacyRevokes,
    setData(value) {
      data = value;
    },
    deviceResult(value) {
      deviceResult = value;
    },
    legacyResult(value) {
      legacyResult = value;
    },
    time(value) {
      now = value;
    },
    async poll() {
      const [id, timer] = [...timers].find(([, item]) => item.delay === 5000);
      timers.delete(id);
      timer.fn();
      await flushMobileUi();
    },
  };
}

test("device rows show pending, relative last-seen time, pairing time and migration in every language", async () => {
  for (const lang of Object.keys(i18nContext.ClawdSettingsI18n.STRINGS)) {
    const h = mobileDevicesHarness({
      lang,
      devices: [DEVICE, { ...DEVICE, id: "d_fedcba9876543210", origin: "legacy", state: "active" }],
    });
    await flushMobileUi();
    const rows = h.body.querySelectorAll(".mobile-device-row");
    assert.equal(rows.length, 2);
    assert.match(textOf(rows[0]), /iPhone · Safari/);
    assert.ok(textOf(rows[0]).includes(h.strings.mobileDevicePending));
    const relative = new Intl.RelativeTimeFormat(lang, { numeric: "auto" }).format(-1, "minute");
    assert.ok(textOf(rows[1]).includes(h.strings.mobileDeviceLastSeen.replace("{time}", relative)));
    assert.ok(textOf(rows[1]).includes(h.strings.mobileDeviceMigrated));
    assert.ok(
      textOf(rows[0]).includes(
        h.strings.mobileDevicePairedAt.replace(
          "{time}",
          new Date(DEVICE.createdAt).toLocaleString(lang)
        )
      )
    );
  }
});

test("device revoke confirms first, cancellation does nothing, success refreshes immediately", async () => {
  const h = mobileDevicesHarness();
  await flushMobileUi();
  const button = h.body.querySelector(".mobile-device-revoke");
  h.choices.push("cancel");
  await button.click();
  assert.equal(h.revoked.length, 0);
  assert.ok(h.dialogs[0].detail.includes(DEVICE.name));
  h.choices.push("revoke");
  const pending = button.click();
  assert.equal(h.revoked.length, 0);
  await pending;
  assert.deepEqual(h.revoked, [DEVICE.id]);
  assert.ok(textOf(h.body).includes(h.strings.mobileDevicesEmpty));
  assert.equal(h.reads(), 2);
});

for (const mayHoldLegacy of [false, true]) {
  for (const legacyActive of [false, true]) {
    test(`legacy reminder requires both mayHoldLegacy=${mayHoldLegacy} and current legacyActive=${legacyActive}`, async () => {
      const h = mobileDevicesHarness({ legacyActive: true });
      await flushMobileUi();
      h.setData({ status: "ok", devices: [DEVICE], legacyActive });
      h.deviceResult({ status: "ok", mayHoldLegacy });
      h.choices.push("revoke", "later");
      await h.body.querySelector(".mobile-device-revoke").click();
      assert.equal(h.dialogs.length, mayHoldLegacy && legacyActive ? 2 : 1);
      if (mayHoldLegacy && legacyActive) {
        assert.equal(h.dialogs[1].detail, h.strings.mobileDeviceMayHoldLegacy);
        assert.deepEqual(
          h.dialogs[1].actions.map((action) => action.label),
          [h.strings.mobileRevokeLater, h.strings.mobileRevokeLegacy]
        );
      }
      assert.equal(h.legacyRevokes(), 0);
    });
  }
}

test("legacy reminder can lead to confirmed legacy revocation", async () => {
  const h = mobileDevicesHarness({ legacyActive: true });
  await flushMobileUi();
  h.deviceResult({ status: "ok", mayHoldLegacy: true });
  h.choices.push("revoke", "revoke", "revoke");
  await h.body.querySelector(".mobile-device-revoke").click();
  assert.equal(h.dialogs[2].detail, h.strings.mobileRevokeLegacyConfirm);
  assert.equal(h.legacyRevokes(), 1);
  assert.ok(textOf(h.body).includes(h.strings.mobileDevicesEmpty));
});

test("legacy row appears only while active and requires confirmation", async () => {
  const h = mobileDevicesHarness({ devices: [], legacyActive: true });
  await flushMobileUi();
  assert.ok(textOf(h.body).includes(h.strings.mobileLegacyDevices));
  const button = h.body.querySelector(".mobile-device-revoke");
  h.choices.push("cancel");
  await button.click();
  assert.equal(h.legacyRevokes(), 0);
  assert.equal(h.dialogs[0].detail, h.strings.mobileRevokeLegacyConfirm);
  h.choices.push("revoke");
  await button.click();
  assert.equal(h.legacyRevokes(), 1);
  assert.equal(h.body.querySelector(".mobile-device-revoke"), null);
  assert.ok(textOf(h.body).includes(h.strings.mobileDevicesEmpty));
});

test("legacy row explains that the old link stays valid until revoked, in every language", async () => {
  for (const lang of Object.keys(i18nContext.ClawdSettingsI18n.STRINGS)) {
    const h = mobileDevicesHarness({ lang, legacyActive: true });
    await flushMobileUi();
    const [paired, legacy] = h.body.querySelectorAll(".mobile-device-row");
    assert.ok(h.strings.mobileLegacyDevicesDesc, `${lang}.mobileLegacyDevicesDesc`);
    assert.deepEqual(
      legacy.querySelectorAll(".row-desc").map((node) => node.textContent),
      [h.strings.mobileLegacyDevicesDesc]
    );
    assert.ok(!textOf(paired).includes(h.strings.mobileLegacyDevicesDesc));
  }
});

for (const failure of ["device", "legacy", "partial"]) {
  test(`revocation reports ${failure} failure and refreshes the list`, async () => {
    const h = mobileDevicesHarness({
      legacyActive: failure !== "device",
      devices: failure === "device" ? [DEVICE] : [],
    });
    await flushMobileUi();
    const result = { status: "error", message: "disk full", partialRevoke: failure === "partial" };
    h.deviceResult(result);
    h.legacyResult(result);
    h.choices.push("revoke", "ok");
    await h.body.querySelector(".mobile-device-revoke").click();
    assert.equal(
      h.dialogs[1].detail,
      failure === "partial" ? h.strings.mobilePartialRevokeFailure : "disk full"
    );
    assert.equal(h.reads(), 2);
    assert.equal(
      h.body.querySelectorAll(".mobile-device-row").length,
      failure === "partial" ? 0 : 1
    );
  });
}

test("device list shows read errors and recovers on the next poll", async () => {
  const h = mobileDevicesHarness();
  await flushMobileUi();
  h.api.getMobileDevices = async () => {
    throw new Error("read failed");
  };
  await h.poll();
  assert.equal(h.body.querySelector(".mobile-info-error").textContent, "read failed");
  h.api.getMobileDevices = async () => ({ status: "ok", devices: [], legacyActive: false });
  await h.poll();
  assert.ok(textOf(h.body).includes(h.strings.mobileDevicesEmpty));
});

test("unchanged polls preserve row and button nodes while updating relative time", async () => {
  const h = mobileDevicesHarness({ devices: [{ ...DEVICE, state: "active" }] });
  await flushMobileUi();
  const row = h.body.querySelector(".mobile-device-row");
  const button = h.body.querySelector(".mobile-device-revoke");
  const status = h.body.querySelector(".mobile-device-status");
  const previous = status.textContent;
  h.time(1120000);
  await h.poll();
  assert.equal(h.body.querySelector(".mobile-device-row"), row);
  assert.equal(h.body.querySelector(".mobile-device-revoke"), button);
  assert.notEqual(status.textContent, previous);
  assert.equal(h.reads(), 2);
  h.document.visibilityState = "hidden";
  await h.poll();
  assert.equal(h.reads(), 2);
});

test("device list is absent when mobile preview is disabled", async () => {
  const h = mobileDevicesHarness({ enabled: false });
  await flushMobileUi();
  assert.equal(h.reads(), 0);
  assert.equal(h.body.querySelector("#mobile-devices"), null);
});

test("reset access immediately refreshes paired devices too", async () => {
  const h = mobileDevicesHarness({ legacyActive: true });
  await flushMobileUi();
  const reset = h.body.children
    .flatMap((child) => child.children)
    .find((child) => child.labelKey === "mobileReset");
  reset.click();
  await flushMobileUi();
  assert.ok(textOf(h.body).includes(h.strings.mobileDevicesEmpty));
  assert.equal(h.reads(), 2);
});

test("every language defines device list, confirmation and failure text", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8");
  const keys = [...source.matchAll(/(?:t\(|labelKey:\s*)["'](mobile[A-Za-z]+)["']/g)].map(
    (match) => match[1]
  );
  for (const [lang, strings] of Object.entries(i18nContext.ClawdSettingsI18n.STRINGS)) {
    for (const key of keys) assert.ok(strings[key], `${lang}.${key}`);
  }
});

for (const failure of ["reject", "error"]) {
  test(`pairing info recovers after success, ${failure}, and the same success`, async () => {
    const timers = new Map();
    let timerId = 0;
    let reads = 0;
    const info = {
      status: "ok",
      port: 23334,
      lanIp: "192.0.2.1",
      pairCode: "ABCD1234",
      pairExpiresAt: 2000000000000,
      pairUrl: "http://192.0.2.1:23334/mobile/?pair=ABCD1234",
    };
    const context = vm.createContext({
      Promise,
      Date,
      navigator: {},
      document: { visibilityState: "visible", createElement: () => new FakeElement() },
      setTimeout(fn, delay) {
        timers.set(++timerId, { fn, delay });
        return timerId;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
      window: {
        settingsAPI: {
          getMobileConnectionInfo: async () => {
            if (++reads === 2) {
              if (failure === "reject") throw new Error("transient IPC failure");
              return { status: "error" };
            }
            return info;
          },
        },
      },
    });
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8"),
      context
    );
    context.ClawdSettingsTabMobile.init({
      state: { snapshot: { mobilePreviewEnabled: true } },
      helpers: {
        t: (key) => key,
        buildSwitchRow: () => new FakeElement(),
        attachDescriptionDisclosure() {},
        buildButton: () => new FakeElement(),
        buildDetailGroup(_label, rows) {
          const group = new FakeElement();
          for (const row of rows) group.appendChild(row);
          return group;
        },
      },
    });
    const body = new FakeElement();
    context.ClawdSettingsTabMobile.renderChannelBody(body);
    await new Promise((resolve) => setImmediate(resolve));
    const container = body.children
      .flatMap((group) => group.children)
      .find((element) => element.id === "mobile-connection-info");
    assert.equal(container.children.length, 5);
    async function poll() {
      const [id, timer] = [...timers].find(([, task]) => task.delay === 5000);
      timers.delete(id);
      timer.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await poll();
    assert.equal(container.children.length, 1);
    assert.equal(container.children[0].textContent, "mobileError");
    await poll();
    assert.equal(reads, 3);
    assert.equal(container.children.length, 5);
    const values = container.children.map((row) => row.children[0].children[1].textContent);
    assert.ok(values.includes("ABCD-1234"));
    assert.ok(values.includes(info.pairUrl));
    const restoredRow = container.children[0];
    await poll();
    assert.strictEqual(
      container.children[0],
      restoredRow,
      "unchanged visible info still avoids a redraw"
    );
  });
}

test("all language packs define mobileCopyFailed and mobileRetry", () => {
  for (const [locale, strings] of Object.entries(i18nContext.ClawdSettingsI18n.STRINGS)) {
    for (const key of ["mobileCopyFailed", "mobileRetry"]) {
      assert.equal(typeof strings[key], "string", `${locale}.${key}`);
      assert.ok(strings[key].trim().length > 0, `${locale}.${key} must be non-empty`);
    }
  }
});

test("copy button shows mobileCopyFailed on missing or rejected clipboard, clears prior timer, and guards disconnect", async () => {
  const timers = new Map();
  const cleared = [];
  let timerId = 0;
  const stateCalls = [];
  let clipboardImpl = null;

  const context = vm.createContext({
    console,
    Promise,
    Date,
    navigator: {
      get clipboard() {
        return clipboardImpl;
      },
    },
    document: { createElement: () => new FakeElement(), visibilityState: "visible" },
    setTimeout(fn, delay) {
      const id = ++timerId;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      if (id != null) cleared.push(id);
      timers.delete(id);
    },
    window: {
      settingsAPI: {
        getMobileConnectionInfo: async () => ({
          status: "ok",
          port: 23334,
          lanIp: "192.0.2.10",
          pairCode: "ABCD1234",
          pairUrl: "http://192.0.2.10:23334/mobile/?pair=ABCD1234",
        }),
        getMobileDevices: async () => ({ status: "ok", devices: [], legacyActive: false }),
      },
    },
  });
  context.globalThis = context;
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8"),
    context
  );

  const strings = i18nContext.ClawdSettingsI18n.STRINGS.en;
  context.ClawdSettingsTabMobile.init({
    state: { snapshot: { mobilePreviewEnabled: true, lang: "en" } },
    helpers: {
      t: (key) => strings[key] || key,
      buildSwitchRow: () => new FakeElement(),
      attachDescriptionDisclosure() {},
      buildDetailGroup(_label, rows) {
        const group = new FakeElement();
        for (const r of rows) group.appendChild(r);
        return group;
      },
      buildButton(config) {
        const button = new FakeElement();
        button.className = config.className || "";
        button.labelKey = config.labelKey;
        button.textContent = strings[config.labelKey] || config.labelKey;
        return button;
      },
      setButtonState(button, patch) {
        stateCalls.push({ button, patch });
        if (Object.hasOwn(patch, "labelKey")) {
          button.labelKey = patch.labelKey;
          button.textContent = strings[patch.labelKey] || patch.labelKey;
        }
      },
    },
  });

  const body = new FakeElement();
  context.ClawdSettingsTabMobile.renderChannelBody(body);
  await flushMobileUi();

  const copyBtn = body.querySelector(".mobile-copy");
  assert.ok(copyBtn, "copy button should be rendered");

  // 1. Missing navigator.clipboard -> mobileCopyFailed, schedules 1500ms reset.
  copyBtn.click();
  assert.equal(copyBtn.labelKey, "mobileCopyFailed");
  const firstTimerEntry = [...timers].find(([, t]) => t.delay === 1500);
  assert.ok(firstTimerEntry, "should schedule 1500ms reset timer");
  const firstTimerId = firstTimerEntry[0];

  // 2. Rejected writeText on repeated click clears prior timer and shows mobileCopyFailed.
  clipboardImpl = {
    writeText: () => Promise.reject(new Error("clipboard denied")),
  };
  copyBtn.click();
  await flushMobileUi();
  assert.ok(cleared.includes(firstTimerId), "repeated click must clear active reset timer");
  assert.equal(copyBtn.labelKey, "mobileCopyFailed");

  const secondTimerEntry = [...timers].find(([, t]) => t.delay === 1500);
  assert.ok(secondTimerEntry, "should schedule replacement 1500ms reset timer");
  secondTimerEntry[1].fn();
  assert.equal(copyBtn.labelKey, "mobileCopy");

  // 3. Disconnected button skips delayed reset safely.
  clipboardImpl = {
    writeText: () => Promise.resolve(),
  };
  copyBtn.click();
  await flushMobileUi();
  assert.equal(copyBtn.labelKey, "mobileCopied");
  const thirdTimerEntry = [...timers].find(([, t]) => t.delay === 1500);
  assert.ok(thirdTimerEntry);
  const callsBeforeDisconnect = stateCalls.length;
  copyBtn._connected = false;
  thirdTimerEntry[1].fn();
  assert.equal(
    stateCalls.length,
    callsBeforeDisconnect,
    "disconnected copy button must not update state"
  );
});

test("footer refresh and reset buttons lock pending during IPC, catch rejections, and restore state", async () => {
  let resolveRefresh;
  let rejectReset;
  let refreshCalls = 0;
  let resetCalls = 0;
  let confirmChoice = "reset";
  const dialogs = [];
  const stateHistory = [];

  const context = vm.createContext({
    console,
    Promise,
    Date,
    navigator: {},
    document: { createElement: () => new FakeElement(), visibilityState: "visible" },
    setTimeout: () => 1,
    clearTimeout() {},
    window: {
      settingsAPI: {
        getMobileConnectionInfo: async () => ({
          status: "ok",
          port: 23334,
          lanIp: "192.0.2.10",
          pairCode: "ABCD1234",
        }),
        getMobileDevices: async () => ({ status: "ok", devices: [], legacyActive: false }),
        refreshMobilePairCode: () => {
          refreshCalls++;
          return new Promise((resolve, reject) => {
            resolveRefresh = { resolve, reject };
          });
        },
        resetMobileAccess: () => {
          resetCalls++;
          return new Promise((_resolve, reject) => {
            rejectReset = reject;
          });
        },
      },
    },
  });
  context.globalThis = context;
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8"),
    context
  );

  const strings = i18nContext.ClawdSettingsI18n.STRINGS.en;
  context.ClawdSettingsTabMobile.init({
    state: { snapshot: { mobilePreviewEnabled: true, lang: "en" } },
    helpers: {
      t: (key) => strings[key] || key,
      buildSwitchRow: () => new FakeElement(),
      attachDescriptionDisclosure() {},
      buildDetailGroup(_label, rows) {
        const group = new FakeElement();
        for (const r of rows) group.appendChild(r);
        return group;
      },
      buildButton(config) {
        const button = new FakeElement();
        button.className = config.className || "";
        button.labelKey = config.labelKey;
        button.disabled = false;
        return button;
      },
      setButtonState(button, patch) {
        stateHistory.push({ labelKey: button.labelKey, patch });
        if (Object.hasOwn(patch, "pending")) {
          button.disabled = patch.pending === true;
          button.setAttribute("aria-busy", patch.pending ? "true" : "false");
        }
      },
      showSettingsConfirmModal: async () => confirmChoice,
      showSettingsDialog: async (config) => {
        dialogs.push(config);
        return "ok";
      },
    },
  });

  const body = new FakeElement();
  context.ClawdSettingsTabMobile.renderChannelBody(body);
  await flushMobileUi();

  const refreshBtn = body.querySelector(".mobile-refresh-pair-code");
  const resetBtn = body.querySelector(".mobile-reset");
  assert.ok(refreshBtn && resetBtn);

  // Refresh: locks pending, suppresses duplicate click, catches rejection, restores pending: false.
  const refreshPromise = refreshBtn.click();
  assert.equal(refreshBtn.disabled, true);
  assert.equal(refreshBtn.getAttribute("aria-busy"), "true");
  refreshBtn.click();
  assert.equal(refreshCalls, 1, "duplicate click while pending must be ignored");

  resolveRefresh.reject(new Error("refresh IPC crashed"));
  await refreshPromise;
  assert.equal(dialogs.at(-1).title, strings.mobileRefreshPairCode);
  assert.equal(dialogs.at(-1).detail, "refresh IPC crashed");
  assert.equal(refreshBtn.disabled, false);
  assert.equal(refreshBtn.getAttribute("aria-busy"), "false");

  // Reset: cancel does not lock or call IPC.
  confirmChoice = "cancel";
  await resetBtn.click();
  assert.equal(resetCalls, 0);
  assert.equal(resetBtn.disabled, false);

  // Reset: confirmed locks pending, suppresses duplicate click, catches rejection, guards disconnect.
  confirmChoice = "reset";
  const resetPromise = resetBtn.click();
  await flushMobileUi();
  assert.equal(resetCalls, 1);
  assert.equal(resetBtn.disabled, true);
  assert.equal(resetBtn.getAttribute("aria-busy"), "true");
  resetBtn.click();
  assert.equal(resetCalls, 1, "duplicate reset click while pending must be ignored");

  rejectReset(new Error("reset IPC crashed"));
  await resetPromise;
  assert.equal(dialogs.at(-1).title, strings.mobileReset);
  assert.equal(dialogs.at(-1).detail, "reset IPC crashed");
  assert.equal(resetBtn.disabled, false);
  assert.equal(resetBtn.getAttribute("aria-busy"), "false");

  // Disconnected button does not call setButtonState in finally.
  const historyBeforeDisconnect = stateHistory.length;
  const secondRefresh = refreshBtn.click();
  assert.equal(stateHistory.length, historyBeforeDisconnect + 1);
  refreshBtn._connected = false;
  resolveRefresh.resolve({ status: "ok" });
  await secondRefresh;
  assert.equal(
    stateHistory.length,
    historyBeforeDisconnect + 1,
    "disconnected footer button must skip finally setButtonState"
  );
});

test("connection info and paired devices errors render role=alert with inline Retry buttons that recover", async () => {
  let infoReads = 0;
  let deviceReads = 0;
  let failInfo = true;
  let failDevices = true;

  const context = vm.createContext({
    console,
    Promise,
    Date,
    Intl,
    navigator: {},
    document: { createElement: () => new FakeElement(), visibilityState: "visible" },
    setTimeout: () => 1,
    clearTimeout() {},
    window: {
      settingsAPI: {
        getMobileConnectionInfo: async () => {
          infoReads++;
          if (failInfo) return { status: "error" };
          return {
            status: "ok",
            port: 23334,
            lanIp: "192.0.2.20",
            pairCode: "WXYZ5678",
            pairUrl: "http://192.0.2.20:23334/mobile/?pair=WXYZ5678",
          };
        },
        getMobileDevices: async () => {
          deviceReads++;
          if (failDevices) return { status: "error", message: "devices unavailable" };
          return { status: "ok", devices: [DEVICE], legacyActive: false };
        },
      },
    },
  });
  context.globalThis = context;
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../src/settings-tab-mobile.js"), "utf8"),
    context
  );

  const strings = i18nContext.ClawdSettingsI18n.STRINGS.en;
  context.ClawdSettingsTabMobile.init({
    state: { snapshot: { mobilePreviewEnabled: true, lang: "en" } },
    helpers: {
      t: (key) => strings[key] || key,
      buildSwitchRow: () => new FakeElement(),
      attachDescriptionDisclosure() {},
      buildDetailGroup(_label, rows) {
        const group = new FakeElement();
        for (const r of rows) group.appendChild(r);
        return group;
      },
      buildButton(config) {
        const button = new FakeElement();
        button.className = config.className || "";
        button.labelKey = config.labelKey;
        button.textContent = strings[config.labelKey] || config.labelKey;
        return button;
      },
    },
  });

  const body = new FakeElement();
  context.ClawdSettingsTabMobile.renderChannelBody(body);
  await flushMobileUi();

  const infoContainer = body.querySelector("#mobile-connection-info");
  const devicesContainer = body.querySelector("#mobile-devices");

  const infoAlert = infoContainer.querySelector(".mobile-info-error-row");
  assert.ok(infoAlert, "connection info error row should be rendered");
  assert.equal(infoAlert.getAttribute("role"), "alert");
  assert.equal(infoAlert.textContent, strings.mobileError);
  const infoRetry = infoAlert.querySelector(".mobile-retry");
  assert.ok(infoRetry, "connection info error should have a Retry button");
  assert.equal(infoRetry.textContent, strings.mobileRetry);

  const devicesAlert = devicesContainer.querySelector(".mobile-info-error-row");
  assert.ok(devicesAlert, "paired devices error row should be rendered");
  assert.equal(devicesAlert.getAttribute("role"), "alert");
  assert.equal(devicesAlert.textContent, "devices unavailable");
  const devicesRetry = devicesAlert.querySelector(".mobile-retry");
  assert.ok(devicesRetry, "paired devices error should have a Retry button");
  assert.equal(devicesRetry.textContent, strings.mobileRetry);

  // Clicking Retry on devices even when the error repeats re-renders cleanly (lastDevices reset).
  devicesRetry.click();
  await flushMobileUi();
  assert.equal(deviceReads, 2);
  const devicesRetryAfterRepeat = devicesContainer.querySelector(".mobile-retry");
  assert.ok(devicesRetryAfterRepeat);

  // Clicking Retry when backend recovers restores both sections.
  failInfo = false;
  failDevices = false;
  infoRetry.click();
  devicesRetryAfterRepeat.click();
  await flushMobileUi();

  assert.equal(infoReads, 2);
  assert.equal(deviceReads, 3);
  assert.equal(infoContainer.querySelector(".mobile-info-error-row"), null);
  assert.ok(infoContainer.querySelectorAll(".mobile-conn-row").length >= 3);
  assert.equal(devicesContainer.querySelector(".mobile-info-error-row"), null);
  assert.equal(devicesContainer.querySelectorAll(".mobile-device-row").length, 1);
});
