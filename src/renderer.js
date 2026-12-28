// --- Render window: pure view coordinator ---
// All input (pointer/drag/click) is handled by the hit window (hit-renderer.js).
// Subsystem logic is delegated to the six sequential renderer-*.js domain modules.

const container = document.getElementById("pet-container");
const clipLayer = document.getElementById("pet-clip");
const facingStage = document.getElementById("pet-facing-stage") || container;
const motionStage = document.getElementById("pet-motion-stage") || container;
const assetDirectionStage = document.getElementById("pet-asset-direction-stage") || container;
const mediaLayer = document.getElementById("pet-media-layer") || container;
const particleLayer = document.getElementById("pet-particle-layer") || container;
const accessoryEl = document.getElementById("clawd-accessory");
const mouthAccessoryEl = document.getElementById("clawd-mouth-accessory");
const accessoryLayout = globalThis.petAccessoryLayout || null;
const accessoryDescriptor = globalThis.petAccessoryDescriptor || null;
const visualSwapPolicy = globalThis.petVisualSwapPolicy || {};
const SWAP_LOAD_FALLBACK_MS = visualSwapPolicy.SWAP_LOAD_FALLBACK_MS || 3000;
const ACCESSORY_SETTLE_TIMEOUT_MS = visualSwapPolicy.ACCESSORY_SETTLE_TIMEOUT_MS || 3000;
const SWAP_VISIBILITY_RESCUE_BUFFER_MS = visualSwapPolicy.SWAP_VISIBILITY_RESCUE_BUFFER_MS || 750;

const CODEX_PET_VISUAL_BY_FILE = Object.freeze({
  "codex-pet-idle-loop.svg": "idle-loop",
  "codex-pet-idle-static.svg": "idle-static",
  "codex-pet-waving-loop.svg": "waving-loop",
  "codex-pet-waving-once.svg": "waving-once",
  "codex-pet-jumping-loop.svg": "jumping-loop",
  "codex-pet-jumping-once.svg": "jumping-once",
  "codex-pet-failed-loop.svg": "failed-loop",
  "codex-pet-waiting-loop.svg": "waiting-loop",
  "codex-pet-running-loop.svg": "running-loop",
  "codex-pet-review-loop.svg": "review-loop",
  "codex-pet-drag-directional-loop.svg": "drag-directional",
});

for (const [globalName, fileName] of [
  ["ClawdRendererAudio", "renderer-audio.js"],
  ["ClawdRendererSamplingPower", "renderer-sampling-power.js"],
  ["ClawdRendererAccessories", "renderer-accessories.js"],
  ["ClawdRendererEyeTracking", "renderer-eye-tracking.js"],
  ["ClawdRendererReactions", "renderer-reactions.js"],
  ["ClawdRendererRecovery", "renderer-recovery.js"],
]) {
  if (!globalThis[globalName] || typeof globalThis[globalName].create !== "function") {
    throw new Error(`${fileName} failed to load before renderer.js`);
  }
}

let _trustedScriptedSvgFiles = new Set();
let _imgCacheBustSeq = 0;
let currentDisplayedAssetUrl = null;
let pendingAssetUrl = null;
let _petTintPayload = { id: "none", filter: "" };
const rt = {
  clawdEl: document.getElementById("clawd"),
  pendingNext: null,
  pendingSvgFile: null,
  get pendingAssetUrl() {
    return pendingAssetUrl;
  },
  set pendingAssetUrl(v) {
    pendingAssetUrl = v;
  },
  activeSwapToken: 0,
  currentState: null,
  currentDisplayedState: null,
  currentDisplayedSvg: null,
  get currentDisplayedAssetUrl() {
    return currentDisplayedAssetUrl;
  },
  currentIdleSvg: null,
  petHidden: false,
  dndEnabled: false,
  miniLeftFlip: false,
  tc: window.themeConfig || {},
  lowPowerIdleMode: false,
  lowPowerSvgPaused: false,
  isReacting: false,
  reactTimer: null,
  isSettingsPreviewReaction: false,
  isDragReacting: false,
  currentDragSvg: null,
  currentDragDirection: null,
  eyeTarget: null,
  bodyTarget: null,
  shadowTarget: null,
  lastEyeDx: 0,
  lastEyeDy: 0,
  lastCloudlingPointerPayload: null,
  pendingSystemWakeId: null,
  _assetsPath: undefined,
  _sourceAssetsPath: undefined,
  _viewBox: undefined,
  _layout: undefined,
  _eyeIds: undefined,
  _bodyScale: undefined,
  _shadowStretch: undefined,
  _shadowShift: undefined,
  _eyeTrackingStates: undefined,
  _forceSvgObjectChannel: false,
  _objectChannelFiles: new Set(),
  _discreteSampling: new Map(),
  _lowPowerStaticImageOverrides: {},
  _miniViewBox: null,
  _fileViewBoxes: {},
  _dragSvg: undefined,
  _dragSvgs: undefined,
  _idleFollowSvg: undefined,
  _initialIdleSvg: undefined,
  _glyphFlipDefs: undefined,
  _objectScaleCSS: undefined,
  _fileScales: {},
  _fileOffsets: {},
  _transitions: {},
  _miniFlipAssets: false,
  _hasRoamVisual: false,
  _roamFlipAssets: false,
  _roamHeadingLeft: false,
  _rightSideMirrorFiles: [],
  _petOnRightSide: false,
  _inMiniMode: false,
  _miniPreEntryMode: false,
  _viewportOffsetY: 0,
  _viewportOffsetX: 0,
  get _petTintPayload() {
    return _petTintPayload;
  },
  set _petTintPayload(v) {
    _petTintPayload = v;
  },
  _petTintSupported: false,
  _accessoryThemeId: null,
  _lastAccessoryGeneration: 0,
  _useLayeredTracking: false,
  _trackingLayersConfig: null,
  _themeMaxOffset: 20,
  _trackingLayers: null,
  _layeredTrackingObj: null,
  _layeredTrackingDocument: null,
  _layerTargetDx: 0,
  _layerTargetDy: 0,
  reducedMotion: !!(window.themeConfig && window.themeConfig.reducedMotion),
  isReducedMotionActive: () => false,
};

const _initialMatchMedia = typeof window.matchMedia === "function" ? window.matchMedia : null;
const _reducedMotionMediaQuery = _initialMatchMedia
  ? _initialMatchMedia.call(window, "(prefers-reduced-motion: reduce)")
  : null;
let _osReducedMotion = !!(_reducedMotionMediaQuery && _reducedMotionMediaQuery.matches);

function isReducedMotionActive() {
  if (rt.reducedMotion || _osReducedMotion) return true;
  if (typeof window.matchMedia === "function" && window.matchMedia !== _initialMatchMedia) {
    try {
      const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
      return !!(mq && mq.matches);
    } catch {
      return false;
    }
  }
  return false;
}
rt.isReducedMotionActive = isReducedMotionActive;
for (const key of ["clawdEl", "currentDisplayedSvg", "pendingNext"]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    enumerable: false,
    get() {
      return rt[key];
    },
    set(value) {
      rt[key] = value;
    },
  });
}

globalThis.ClawdRendererAudio.create();
const samplingPower = globalThis.ClawdRendererSamplingPower.create({
  rt,
  getAccessorySlot: (...a) => accessories.getAccessorySlot(...a),
  cancelAccessoryFollow: (...a) => accessories.cancelAccessoryFollow(...a),
  cancelJugglingFrontLoop: (...a) => accessories.cancelJugglingFrontLoop(...a),
  refreshAccessoryLayout: (...a) => refreshAccessoryLayout(...a),
  cancelLayerAnimLoop: (...a) => eyeTracking._cancelLayerAnimLoop(...a),
  syncAccessorySvgLowPowerPaused: (...a) => globalThis.syncAccessorySvgLowPowerPaused(...a),
});
const accessories = globalThis.ClawdRendererAccessories.create({
  rt,
  assetDirectionStage,
  accessoryEl,
  mouthAccessoryEl,
  accessoryLayout,
  accessoryDescriptor,
  ACCESSORY_SETTLE_TIMEOUT_MS,
  discreteSamplingFollowByDocument: samplingPower.discreteSamplingFollowByDocument,
  displayScaleZoomByDocument: samplingPower.displayScaleZoomByDocument,
  setAccessorySvgLowPowerPaused: (...a) => samplingPower.setAccessorySvgLowPowerPaused(...a),
  shouldSuppressPassiveTrackingForLowPower: (...a) =>
    samplingPower.shouldSuppressPassiveTrackingForLowPower(...a),
  resolveViewBox: (...a) => resolveViewBox(...a),
  clearTestReactionVisuals: (...a) => reactions.clearTestReactionVisuals(...a),
  needsObjectChannel: (...a) => needsObjectChannel(...a),
  getPendingSwapState: (...a) => recovery.getPendingSwapState(...a),
  cancelPendingSwap: (...a) => cancelPendingSwap(...a),
  swapToFile: (...a) => swapToFile(...a),
  detachEyeTracking: (...a) => eyeTracking.detachEyeTracking(...a),
});
const reactions = globalThis.ClawdRendererReactions.create({
  rt,
  facingStage,
  motionStage,
  particleLayer,
  CODEX_PET_VISUAL_BY_FILE,
  resumeCurrentSvgForLowPower: (...a) => samplingPower.resumeCurrentSvgForLowPower(...a),
  applyNormalizedLayoutStyle: (...a) => applyNormalizedLayoutStyle(...a),
  normalizeVisualRequest: (...a) => recovery.normalizeVisualRequest(...a),
  notifyVisualSettlement: (...a) => recovery.notifyVisualSettlement(...a),
  getPetMediaElements: (...a) => getPetMediaElements(...a),
  applyPetTintToJugglingFront: (...a) => accessories.applyPetTintToJugglingFront(...a),
  swapToFile: (...a) => swapToFile(...a),
  detachEyeTracking: (...a) => eyeTracking.detachEyeTracking(...a),
});
const eyeTracking = globalThis.ClawdRendererEyeTracking.create({
  rt,
  shouldSuppressPassiveTrackingForLowPower: (...a) =>
    samplingPower.shouldSuppressPassiveTrackingForLowPower(...a),
  noteLowPowerActivity: (...a) => samplingPower.noteLowPowerActivity(...a),
  initWithConfig: (...a) => initWithConfig(...a),
  setViewportOffset: (...a) => setViewportOffset(...a),
  setViewportOffsetX: (...a) => setViewportOffsetX(...a),
  isSvgFile: (...a) => isSvgFile(...a),
  resolveViewBox: (...a) => resolveViewBox(...a),
  getAccessorySlot: (...a) => accessories.getAccessorySlot(...a),
  accessoryFollowTick: (...a) => accessories.accessoryFollowTick(...a),
});
const recovery = globalThis.ClawdRendererRecovery.create({
  rt,
  clipLayer,
  SWAP_LOAD_FALLBACK_MS,
  SWAP_VISIBILITY_RESCUE_BUFFER_MS,
  visualSwapPolicy,
  displayScaleZoomByDocument: samplingPower.displayScaleZoomByDocument,
  notifyPetVisualReadyOnce: (...a) => notifyPetVisualReadyOnce(...a),
  getPetMediaElements: (...a) => getPetMediaElements(...a),
  getCurrentSvgRoot: (...a) => samplingPower.getCurrentSvgRoot(...a),
  shouldSuppressPassiveTrackingForLowPower: (...a) =>
    samplingPower.shouldSuppressPassiveTrackingForLowPower(...a),
  resumeCurrentSvgForLowPower: (...a) => samplingPower.resumeCurrentSvgForLowPower(...a),
  hasLowPowerPauseStyle: (...a) => samplingPower.hasLowPowerPauseStyle(...a),
  scheduleLowPowerIdlePause: (...a) => samplingPower.scheduleLowPowerIdlePause(...a),
  noteLowPowerActivity: (...a) => samplingPower.noteLowPowerActivity(...a),
  syncJugglingFrontLayer: (...a) => accessories.syncJugglingFrontLayer(...a),
  tracksEyesForFile: (...a) => eyeTracking.tracksEyesForFile(...a),
  applyCloudlingPointerBridge: (...a) => eyeTracking.applyCloudlingPointerBridge(...a),
  swapToFile: (...a) => swapToFile(...a),
  applyEyeMove: (...a) => eyeTracking.applyEyeMove(...a),
  startLayerAnimLoop: (...a) => eyeTracking._startLayerAnimLoop(...a),
  cancelLayerAnimLoop: (...a) => eyeTracking._cancelLayerAnimLoop(...a),
  attachEyeTracking: (...a) => eyeTracking.attachEyeTracking(...a),
  detachEyeTracking: (...a) => eyeTracking.detachEyeTracking(...a),
  isEyeTrackingReady: (...a) => eyeTracking.isEyeTrackingReady(...a),
});

let refreshAccessoryLayout = (...a) => accessories.refreshAccessoryLayout(...a);
function syncAccessorySvgLowPowerPaused(paused) {
  return samplingPower.syncAccessorySvgLowPowerPaused(paused);
}
Object.assign(globalThis, accessories, samplingPower, eyeTracking, reactions, recovery);
globalThis.syncAccessorySvgLowPowerPaused = syncAccessorySvgLowPowerPaused;

function initWithConfig(cfg) {
  rt.tc = cfg || {};
  rt._viewBox = rt.tc.viewBox || { x: -15, y: -25, width: 45, height: 45 };
  rt._layout = rt.tc.layout || null;
  rt._assetsPath = rt.tc.assetsPath || "../assets/svg";
  rt._sourceAssetsPath = rt.tc.sourceAssetsPath || null;
  rt._eyeIds = (rt.tc.eyeTracking && rt.tc.eyeTracking.ids) || {
    eyes: "eyes-js",
    body: "body-js",
    shadow: "shadow-js",
    dozeEyes: "eyes-doze",
  };
  rt._bodyScale = (rt.tc.eyeTracking && rt.tc.eyeTracking.bodyScale) || 0.33;
  rt._shadowStretch = (rt.tc.eyeTracking && rt.tc.eyeTracking.shadowStretch) || 0.15;
  rt._shadowShift = (rt.tc.eyeTracking && rt.tc.eyeTracking.shadowShift) || 0.3;
  rt._eyeTrackingStates = rt.tc.eyeTrackingStates || ["idle", "dozing", "mini-idle"];
  _trustedScriptedSvgFiles = new Set(
    Array.isArray(rt.tc.trustedScriptedSvgFiles) ? rt.tc.trustedScriptedSvgFiles : []
  );
  rt._forceSvgObjectChannel = !!(rt.tc.rendering && rt.tc.rendering.svgChannel === "object");
  rt._objectChannelFiles = new Set(
    rt.tc.rendering && Array.isArray(rt.tc.rendering.objectChannelFiles)
      ? rt.tc.rendering.objectChannelFiles
      : []
  );
  rt._discreteSampling = new Map(
    rt.tc.rendering &&
      rt.tc.rendering.discreteSampling &&
      typeof rt.tc.rendering.discreteSampling === "object"
      ? Object.entries(rt.tc.rendering.discreteSampling)
      : []
  );
  rt._lowPowerStaticImageOverrides =
    (rt.tc.rendering && rt.tc.rendering.lowPowerStaticImageOverrides) || {};
  rt._petTintSupported = rt.tc.petTintSupported === true;
  if (Object.hasOwn(rt.tc, "petTintPayload")) {
    _petTintPayload = reactions.normalizePetTintPayload(rt.tc.petTintPayload);
  }
  accessories.initConfig();
  _imgCacheBustSeq = 0;
  rt._miniViewBox = rt.tc.miniModeViewBox || null;
  rt._fileViewBoxes = rt.tc.fileViewBoxes || {};
  rt._dragSvg = rt.tc.dragSvg || null;
  rt._dragSvgs = rt.tc.dragSvgs || {};
  rt.isDragReacting = false;
  rt.currentDragSvg = null;
  rt.currentDragDirection = null;
  rt._idleFollowSvg = rt.tc.idleFollowSvg || "clawd-idle-follow.svg";
  // Pre-IPC first frame rests on the user-selected idle visual when one is set.
  rt._initialIdleSvg = rt.tc.idleDefaultVisual || rt._idleFollowSvg;
  rt._glyphFlipDefs = rt.tc.glyphFlips || { "pixel-z": 4, "pixel-z-small": 3 };

  // Layered tracking: detect if theme uses multi-layer config
  rt._useLayeredTracking = !!(rt.tc.eyeTracking && rt.tc.eyeTracking.trackingLayers);
  rt._trackingLayersConfig = rt._useLayeredTracking ? rt.tc.eyeTracking.trackingLayers : null;
  rt._themeMaxOffset = (rt.tc.eyeTracking && rt.tc.eyeTracking.maxOffset) || 20;

  // objectScale — applied via element.style in swapToFile() (CSP blocks <style> injection)
  const os = rt.tc.objectScale || {
    widthRatio: 1.9,
    heightRatio: 1.3,
    offsetX: -0.45,
    offsetY: -0.25,
  };
  rt._objectScaleCSS = {
    width: `${os.widthRatio * 100}%`,
    height: `${os.heightRatio * 100}%`,
    imgWidthBase: (os.imgWidthRatio || os.widthRatio) * 100,
    left: `${os.offsetX * 100}%`,
    imgLeft: `${(os.imgOffsetX != null ? os.imgOffsetX : os.offsetX) * 100}%`,
    // Unified bottom-anchored positioning for both <object> and <img>
    // Theme can override objBottom directly; otherwise derive from offsetY + heightRatio
    objBottom: `${(os.objBottom != null ? os.objBottom : 1 - os.offsetY - os.heightRatio) * 100}%`,
    imgBottom: `${(os.imgBottom != null ? os.imgBottom : 0.05) * 100}%`,
  };
  rt._fileScales = os.fileScales || {};
  rt._fileOffsets = os.fileOffsets || {};
  rt._transitions = rt.tc.transitions || {};
  rt._miniFlipAssets = !!rt.tc.miniFlipAssets;
  rt._hasRoamVisual = !!rt.tc.hasRoamVisual;
  rt._roamFlipAssets = !!rt.tc.roamFlipAssets;
  rt._rightSideMirrorFiles = Array.isArray(rt.tc.rightSideMirrorFiles)
    ? rt.tc.rightSideMirrorFiles
    : [];

  applyObjectScaleStyle(rt.clawdEl, getObjectSvgName(rt.clawdEl), null);
  applyObjectScaleStyle(rt.pendingNext, getObjectSvgName(rt.pendingNext), null);
}

function applyObjectScaleStyle(el, file, state) {
  if (!el || !rt._objectScaleCSS) return;
  if (shouldUseNormalizedLayout(file, state)) {
    applyNormalizedLayoutStyle(el, file, state);
    return;
  }
  const fo = (file && rt._fileOffsets[file]) || null;
  const ox = fo ? fo.x : 0;
  const oy = fo ? fo.y : 0;

  // Unified bottom-anchored positioning: both <object> and <img> use bottom + oy
  if (el.tagName === "IMG") {
    const scale = (file && rt._fileScales[file]) || 1.0;
    el.style.width = `${rt._objectScaleCSS.imgWidthBase * scale}%`;
    el.style.height = "auto";
    el.style.left = `calc(${rt._objectScaleCSS.imgLeft} + ${ox}px)`;
    el.style.top = "auto";
    el.style.bottom = `calc(${rt._objectScaleCSS.imgBottom || "5%"} + ${oy + rt._viewportOffsetY}px)`;
  } else {
    el.style.width = rt._objectScaleCSS.width;
    el.style.height = rt._objectScaleCSS.height;
    el.style.left = `calc(${rt._objectScaleCSS.left} + ${ox}px)`;
    el.style.top = "auto";
    el.style.bottom = `calc(${rt._objectScaleCSS.objBottom} + ${oy + rt._viewportOffsetY}px)`;
  }
}

function isSvgFile(file) {
  return typeof file === "string" && file.toLowerCase().endsWith(".svg");
}

function resolveViewBox(state, file) {
  if (file && rt._fileViewBoxes && rt._fileViewBoxes[file]) return rt._fileViewBoxes[file];
  if (state && state.startsWith("mini-") && rt._miniViewBox) return rt._miniViewBox;
  return rt._viewBox;
}

function viewBoxEquals(a, b) {
  return !!(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

function hasRootViewBoxFileOverride(file) {
  return !!(file && rt._fileViewBoxes && viewBoxEquals(rt._fileViewBoxes[file], rt._viewBox));
}

function shouldUseNormalizedLayout(file, state) {
  if (!rt._layout || !rt._layout.contentBox) return false;
  if (rt._inMiniMode) return false;
  if (hasRootViewBoxFileOverride(file)) return true;
  if ((state && state.startsWith("mini-")) || (file && file.startsWith("mini-"))) return false;
  return true;
}

function applyNormalizedLayoutStyle(el, file, state) {
  const viewBox = resolveViewBox(state, file);
  if (!el || !rt._layout || !rt._layout.contentBox || !viewBox) return;
  const fo = (file && rt._fileOffsets[file]) || null;
  const ox = fo ? fo.x : 0;
  const oy = fo ? fo.y : 0;
  const scale = (file && rt._fileScales[file]) || 1.0;
  const cb = rt._layout.contentBox;
  const centerX = rt._layout.centerX != null ? rt._layout.centerX : cb.x + cb.width / 2;
  const baselineY = rt._layout.baselineY != null ? rt._layout.baselineY : cb.y + cb.height;
  const unitRatio = ((rt._layout.visibleHeightRatio || 0.58) * scale) / cb.height;
  const widthRatio = viewBox.width * unitRatio;
  const heightRatio = viewBox.height * unitRatio;
  const leftRatio =
    (rt._layout.centerXRatio != null ? rt._layout.centerXRatio : 0.5) -
    (centerX - viewBox.x) * unitRatio;
  const bottomRatio =
    (rt._layout.baselineBottomRatio != null ? rt._layout.baselineBottomRatio : 0.05) -
    (viewBox.y + viewBox.height - baselineY) * unitRatio;

  if (el.tagName === "IMG") {
    el.style.width = `${widthRatio * 100}%`;
    el.style.height = "auto";
    el.style.left = `calc(${leftRatio * 100}% + ${ox}px)`;
    el.style.top = "auto";
    el.style.bottom = `calc(${bottomRatio * 100}% + ${oy + rt._viewportOffsetY}px)`;
  } else {
    el.style.width = `${widthRatio * 100}%`;
    el.style.height = `${heightRatio * 100}%`;
    el.style.left = `calc(${leftRatio * 100}% + ${ox}px)`;
    el.style.top = "auto";
    el.style.bottom = `calc(${bottomRatio * 100}% + ${oy + rt._viewportOffsetY}px)`;
  }
}

function setViewportOffset(offsetY) {
  const next = Number.isFinite(offsetY) ? Math.max(0, Math.round(offsetY)) : 0;
  if (next === rt._viewportOffsetY) return;
  rt._viewportOffsetY = next;
  applyObjectScaleStyle(rt.clawdEl, rt.currentDisplayedSvg, rt.currentState);
  if (rt.pendingNext) {
    applyObjectScaleStyle(rt.pendingNext, getObjectSvgName(rt.pendingNext), rt.currentState);
  }
  refreshAccessoryLayout();
}

// Linux outer-edge X offset (composite-only translate on #pet-container).
function setViewportOffsetX(offsetX) {
  const next = Number.isFinite(offsetX) ? Math.round(offsetX) : 0;
  if (next === rt._viewportOffsetX) return;
  rt._viewportOffsetX = next;
  if (container) container.style.translate = `${rt._viewportOffsetX}px 0`;
}

// Shared with the main process's hit geometry via src/pet-accessory-mirror.js
// so the two sides cannot drift apart.
function miniFlipContext() {
  return {
    hasRoamVisual: rt._hasRoamVisual,
    roamHeadingLeft: rt._roamHeadingLeft,
    roamFlipAssets: rt._roamFlipAssets,
    file: rt.currentDisplayedSvg,
    petOnRightSide: rt._petOnRightSide,
    rightSideMirrorFiles: rt._rightSideMirrorFiles,
    miniFlipAssets: rt._miniFlipAssets,
    inMiniMode: rt._inMiniMode,
    miniPreEntryMode: rt._miniPreEntryMode,
    miniLeftFlip: rt.miniLeftFlip,
  };
}

function shouldApplyMiniAssetFlip(state) {
  return petAccessoryMirror.shouldFlipAssetDirection(state, miniFlipContext());
}

// Report composed accessory mirror facing to main.
let _reportedAccessoryMirror = null;
function reportAccessoryMirror(mirrored) {
  const next = !!mirrored;
  if (_reportedAccessoryMirror === next) return;
  try {
    window.electronAPI.reportAccessoryMirror(next);
  } catch {
    // Memo only a delivered value: remembering a send that never landed would
    // dedupe every later attempt and strand main on the stale facing.
    return;
  }
  _reportedAccessoryMirror = next;
}

function applyMiniFlip(el, state = rt.currentState) {
  if (!assetDirectionStage || !assetDirectionStage.style) return;
  const activeFlip = shouldApplyMiniAssetFlip(state);
  if (el) el.__clawdAssetDirectionFlip = activeFlip;
  assetDirectionStage.style.scale = activeFlip ? "-1 1" : "none";
  reportAccessoryMirror(petAccessoryMirror.isAccessoryMirrored(state, miniFlipContext()));

  // Counter-flip fading children whose stamped direction differs.
  const stageWidth = assetDirectionStage.clientWidth || assetDirectionStage.offsetWidth;
  for (const child of getPetMediaElements()) {
    const childFlip = child === el ? activeFlip : child.__clawdAssetDirectionFlip === true;
    if (childFlip === activeFlip) {
      child.style.scale = "none";
      child.style.transformOrigin = "";
      continue;
    }
    const originX =
      Number.isFinite(stageWidth) && Number.isFinite(child.offsetLeft)
        ? stageWidth / 2 - child.offsetLeft
        : null;
    child.style.transformOrigin = originX == null ? "50% 50%" : `${originX}px 50%`;
    child.style.scale = "-1 1";
  }
}

function releaseObject(el) {
  if (!el) return;
  try {
    el.data = "";
  } catch {}
  el.remove();
}

// Release an <img> element from DOM
function releaseImg(el) {
  if (!el) return;
  try {
    el.src = "";
  } catch {}
  el.remove();
}

window.electronAPI.onMiniModeChange((enabled, edge, options) => {
  const preEntry = !!(options && options.preEntry);
  rt._miniPreEntryMode = !!enabled && preEntry;
  rt._inMiniMode = !!enabled && !preEntry;
  if (enabled) clearTestReactionVisuals();
  rt.miniLeftFlip = !!enabled && edge === "left";
  container.classList.toggle("mini-left", rt.miniLeftFlip);
  applyMiniFlip(rt.clawdEl, rt.currentState);
  if (rt.miniLeftFlip) {
    applyGlyphFlipCompensation(rt.clawdEl);
  } else {
    removeGlyphFlipCompensation(rt.clawdEl);
  }
  if (!enabled) applyMiniClip(null);
  if (
    shouldUseCloudlingPointerBridge(rt.currentState, rt.currentDisplayedSvg) &&
    rt.lastCloudlingPointerPayload
  ) {
    applyCloudlingPointerBridge(rt.lastCloudlingPointerPayload);
  }
  refreshAccessoryLayout();
});

function getObjectSvgName(objectEl) {
  if (!objectEl) return null;
  const data =
    objectEl.tagName === "OBJECT"
      ? objectEl.getAttribute("data") || objectEl.data || ""
      : objectEl.getAttribute("src") || objectEl.src || "";
  if (!data) return null;
  const clean = data.split(/[?#]/)[0];
  const parts = clean.split("/");
  return parts[parts.length - 1] || null;
}

// ── Dual-channel rendering ──
// Object channel: <object type="image/svg+xml"> for SVG states needing eye tracking
// or built-in trusted SVG files whose own scripts need a document context.
// Img channel: <img> for all other formats (SVG/GIF/APNG/WebP pure playback)

function needsObjectChannel(state, file) {
  if (!isSvgFile(file)) return false;
  if (isReducedMotionActive()) return true;
  const needsAccessoryFollow = ACCESSORY_SLOT_NAMES.some((slotName) => {
    const slot = getAccessorySlot(slotName);
    const descriptor = getAccessoryDescriptor(slotName, file, state);
    return !!(slot && slot.payload.id !== "none" && descriptor && descriptor.followTarget);
  });
  // biome-ignore format: exact source-text assertion in test/renderer-low-power.test.js
  return rt._forceSvgObjectChannel
    || rt._objectChannelFiles.has(file)
    || needsEyeTracking(state)
    || _trustedScriptedSvgFiles.has(file)
    || needsAccessoryFollow;
}

function getAssetUrl(file) {
  if (!file) return "";
  if (file.endsWith(".svg") || !rt._sourceAssetsPath) {
    return `${rt._assetsPath}/${file}`;
  }
  return `${rt._sourceAssetsPath}/${file}`;
}

rt.currentDisplayedSvg = getObjectSvgName(rt.clawdEl);
rt.currentIdleSvg = rt.currentDisplayedSvg;
let petVisualReadyNotified = false;

function notifyPetVisualReadyOnce() {
  if (petVisualReadyNotified) return;
  if (!window.electronAPI || typeof window.electronAPI.notifyPetVisualReady !== "function") return;
  petVisualReadyNotified = true;
  window.electronAPI.notifyPetVisualReady();
}

function fadeOutAndRemove(el, durationMs) {
  el.style.transition = `opacity ${durationMs}ms ease-out`;
  el.style.opacity = "0";
  setTimeout(() => {
    if (el.tagName === "OBJECT") releaseObject(el);
    else releaseImg(el);
  }, durationMs);
}

function getPetMediaElements() {
  return [...mediaLayer.querySelectorAll("object.clawd-object, img.clawd-img")];
}

function cancelPendingSwap(reason = "superseded", options = {}) {
  const next = rt.pendingNext;
  if (!next) return false;
  const visualRequest = normalizeVisualRequest(next.__clawdVisualRequest);
  const retainedRequest = normalizeVisualRequest(options.retainedRequest);
  const requestRetained = !!(
    visualRequest &&
    retainedRequest &&
    visualRequest.visualGeneration === retainedRequest.visualGeneration
  );
  if (typeof next.__clawdSwapCancelled === "function") {
    next.__clawdSwapCancelled(reason);
  }
  if (next.__clawdImageLoadTimer) {
    clearTimeout(next.__clawdImageLoadTimer);
    next.__clawdImageLoadTimer = null;
  }
  if (next.tagName === "OBJECT") releaseObject(next);
  else releaseImg(next);
  if (rt.pendingNext === next) {
    rt.pendingNext = null;
    rt.pendingSvgFile = null;
    pendingAssetUrl = null;
  }
  if (visualRequest && !requestRetained) {
    notifyVisualSettlement(visualRequest, "failed", {
      actualFile: rt.currentDisplayedSvg || null,
      channel: next.tagName === "OBJECT" ? "object" : "img",
      verified: false,
    });
  }
  return true;
}

function swapToFile(file, state, useObjectChannel, options = {}) {
  const allowImageFallback = options.allowImageFallback !== false;
  const visualRequest = normalizeVisualRequest(options.visualRequest);
  const useObj =
    useObjectChannel !== undefined ? useObjectChannel : needsObjectChannel(state, file);
  const url = getAssetUrl(file);
  const canReuseCodexPetDocument =
    useObj &&
    options.forceDocumentReload !== true &&
    currentDisplayedAssetUrl &&
    getAssetDirectoryUrl(currentDisplayedAssetUrl) === getAssetDirectoryUrl(url) &&
    applyCodexPetVisualToObject(rt.clawdEl, file, {
      direction: rt.isDragReacting && rt.currentDragSvg === file ? rt.currentDragDirection : null,
      restart: true,
      warn: true,
    });
  if (canReuseCodexPetDocument) {
    cancelPendingSwap("superseded", { retainedRequest: visualRequest });
    clearSwapVisibilityRescueTimer();
    rt.currentDisplayedSvg = file;
    rt.currentDisplayedState = state;
    currentDisplayedAssetUrl = url;
    applyObjectScaleStyle(rt.clawdEl, file, state);
    applyPetTintToElement(rt.clawdEl);
    applyMiniFlip(rt.clawdEl, state);
    refreshAccessoryLayout();
    notifyPetVisualReadyOnce();
    settleSuccessfulVisual(visualRequest, file, "bridge", {
      fallback: options.fallbackFromObject === true,
    });
    if (state && tracksEyesForFile(state, file)) attachEyeTracking(rt.clawdEl);
    else detachEyeTracking();
    if (rt.miniLeftFlip) applyGlyphFlipCompensation(rt.clawdEl);
    scheduleLowPowerIdlePause();
    if (typeof options.onReady === "function") options.onReady(rt.clawdEl);
    return;
  }

  const swapToken = ++rt.activeSwapToken;
  cancelPendingSwap("superseded", { retainedRequest: visualRequest });

  rt.pendingSvgFile = file; // track what's loading for dedup
  pendingAssetUrl = url;

  if (useObj) {
    // Object channel: <object type="image/svg+xml">
    const next = document.createElement("object");
    next.type = "image/svg+xml";
    next.className = "clawd-object";
    next.id = "clawd";
    next.style.opacity = "0";
    next.__clawdPendingState = state;
    next.__clawdVisualRequest = visualRequest;
    next.__clawdFallbackFromObject = options.fallbackFromObject === true;
    applyObjectScaleStyle(next, file, state);
    applyPetTintToElement(next);
    let swapCallbackSettled = false;
    const finishSwapReady = () => {
      if (swapCallbackSettled) return;
      swapCallbackSettled = true;
      next.__clawdSwapCancelled = null;
      if (typeof options.onReady === "function") options.onReady(next);
    };
    const finishSwapError = (reason) => {
      if (swapCallbackSettled) return;
      swapCallbackSettled = true;
      next.__clawdSwapCancelled = null;
      if (typeof options.onError === "function") options.onError(reason);
    };
    next.__clawdSwapCancelled = finishSwapError;

    const swap = () => {
      if (rt.pendingNext !== next) return;
      const commitState = getPendingSwapState(next, state);
      if (deferSwapUntilAccessorySettles(file, commitState, next, swap)) return;
      if (swapToken === rt.activeSwapToken) clearSwapVisibilityRescueTimer();
      const fadeInMs = (rt._transitions[file] && rt._transitions[file].in) || 0;
      const fadeOutMs =
        (rt.currentDisplayedSvg &&
          rt._transitions[rt.currentDisplayedSvg] &&
          rt._transitions[rt.currentDisplayedSvg].out) ||
        0;

      if (fadeInMs > 0) {
        next.style.transition = `opacity ${fadeInMs}ms ease-in`;
        next.offsetHeight; // force reflow to trigger transition
      } else {
        next.style.transition = "none";
      }
      if (rt.isDragReacting && rt.currentDragSvg === file && usesDirectionalDragBridge(file)) {
        applyDirectionalDragToObject(next, rt.currentDragDirection, { warn: true });
      }
      next.style.opacity = "1";

      for (const child of [...mediaLayer.querySelectorAll("object.clawd-object, img.clawd-img")]) {
        if (child !== next) {
          if (fadeOutMs > 0) fadeOutAndRemove(child, fadeOutMs);
          else if (child.tagName === "OBJECT") releaseObject(child);
          else releaseImg(child);
        }
      }
      rt.pendingNext = null;
      rt.pendingSvgFile = null;
      pendingAssetUrl = null;
      rt.clawdEl = next;
      rt.currentDisplayedSvg = file;
      rt.currentDisplayedState = commitState;
      currentDisplayedAssetUrl = url;
      applyMiniFlip(next, commitState);
      refreshAccessoryLayout();
      notifyPetVisualReadyOnce();
      settleSuccessfulVisual(next.__clawdVisualRequest, file, "object", {
        fallback: next.__clawdFallbackFromObject === true,
      });
      // Fresh document every time (first load, same-file re-entry, system-wake
      // force reload): each carries its own refreshed animation timeline, so the
      // cap must be reapplied here rather than once per file.
      applyDiscreteSampling(next, file);
      samplingPower.applyReducedMotionToObject(next);

      if (commitState && tracksEyesForFile(commitState, file)) {
        attachEyeTracking(next);
      }
      if (rt.miniLeftFlip) applyGlyphFlipCompensation(next);
      if (
        shouldUseCloudlingPointerBridge(rt.currentState, file) &&
        rt.lastCloudlingPointerPayload
      ) {
        callCloudlingPointerBridge(
          next,
          getDisplayedCloudlingPointerPayload(rt.lastCloudlingPointerPayload)
        );
      }
      scheduleLowPowerIdlePause();
      finishSwapReady();
    };

    const retryThroughImage = (reason) => {
      if (rt.pendingNext !== next) return;
      const retryState = getPendingSwapState(next, state);
      const retryRequest = next.__clawdVisualRequest;
      releaseObject(next);
      if (rt.pendingNext === next) {
        rt.pendingNext = null;
        rt.pendingSvgFile = null;
        pendingAssetUrl = null;
      }
      if (
        !rt.pendingNext &&
        forceImageChannelReload(file, retryState, allowImageFallback, {
          visualRequest: retryRequest,
          onReady: options.onReady,
          onError: options.onError,
        })
      )
        return;
      finishSwapError(reason);
      notifyVisualSettlement(retryRequest, "failed", {
        actualFile: rt.currentDisplayedSvg || null,
        channel: "object",
        verified: false,
      });
    };
    // A load event verifies that Chromium accepted and rendered the object.
    // contentDocument can still be transiently null at this exact callback;
    // reserve that check for the no-load timeout path below.
    next.addEventListener("load", swap, { once: true });
    next.addEventListener("error", () => retryThroughImage("object-load-error"), { once: true });
    // Same cache-bust as the <img> channel below. Chromium reuses the SVG
    // document (and its CSS animation timeline) across loads of the same
    // URL on the object channel too, so one-shot animations for scripted /
    // eye-tracking SVGs would stall on their last frame on re-entry. A fresh
    // query each swap forces a fresh document. Bookkeeping (currentDisplayed
    // /pendingAssetUrl) stays keyed on the base `url`, not the busted one.
    const cacheBust = `${Date.now()}-${++_imgCacheBustSeq}`;
    next.data = `${url}${url.includes("?") ? "&" : "?"}_t=${cacheBust}`;
    mediaLayer.appendChild(next);
    rt.pendingNext = next;
    scheduleSwapVisibilityRescue(swapToken, file, state);
    setTimeout(() => {
      if (rt.pendingNext !== next) return;
      try {
        if (!next.contentDocument) {
          retryThroughImage("object-document-unavailable");
          return;
        }
      } catch {
        retryThroughImage("object-document-inaccessible");
        return;
      }
      swap();
    }, SWAP_LOAD_FALLBACK_MS);
  } else {
    // Img channel: <img> for pure playback (all formats)
    const next = document.createElement("img");
    next.className = "clawd-img";
    next.id = "clawd";
    next.style.opacity = "0";
    next.__clawdPendingState = state;
    next.__clawdVisualRequest = visualRequest;
    next.__clawdFallbackFromObject = options.fallbackFromObject === true;
    applyObjectScaleStyle(next, file, state);
    applyPetTintToElement(next);

    const swap = () => {
      if (rt.pendingNext !== next) return;
      const commitState = getPendingSwapState(next, state);
      if (deferSwapUntilAccessorySettles(file, commitState, next, swap)) return;
      if (next.__clawdImageLoadTimer) {
        clearTimeout(next.__clawdImageLoadTimer);
        next.__clawdImageLoadTimer = null;
      }
      if (swapToken === rt.activeSwapToken) clearSwapVisibilityRescueTimer();
      const fadeInMs = (rt._transitions[file] && rt._transitions[file].in) || 0;
      const fadeOutMs =
        (rt.currentDisplayedSvg &&
          rt._transitions[rt.currentDisplayedSvg] &&
          rt._transitions[rt.currentDisplayedSvg].out) ||
        0;

      if (fadeInMs > 0) {
        next.style.transition = `opacity ${fadeInMs}ms ease-in`;
        next.offsetHeight; // force reflow to trigger transition
      } else {
        next.style.transition = "none";
      }
      next.style.opacity = "1";

      for (const child of [...mediaLayer.querySelectorAll("object.clawd-object, img.clawd-img")]) {
        if (child !== next) {
          if (fadeOutMs > 0) fadeOutAndRemove(child, fadeOutMs);
          else if (child.tagName === "OBJECT") releaseObject(child);
          else releaseImg(child);
        }
      }
      rt.pendingNext = null;
      rt.pendingSvgFile = null;
      pendingAssetUrl = null;
      rt.clawdEl = next;
      rt.currentDisplayedSvg = file;
      rt.currentDisplayedState = commitState;
      currentDisplayedAssetUrl = url;
      applyMiniFlip(next, commitState);
      refreshAccessoryLayout();
      notifyPetVisualReadyOnce();
      settleSuccessfulVisual(next.__clawdVisualRequest, file, "img", {
        fallback: next.__clawdFallbackFromObject === true,
      });
      scheduleLowPowerIdlePause();
      if (typeof options.onReady === "function") options.onReady(next);
    };

    next.addEventListener("load", swap, { once: true });
    const failImageSwap = (reason) => {
      if (rt.pendingNext !== next) return;
      if (next.__clawdImageLoadTimer) {
        clearTimeout(next.__clawdImageLoadTimer);
        next.__clawdImageLoadTimer = null;
      }
      if (next.tagName === "IMG") releaseImg(next);
      if (rt.pendingNext === next) {
        rt.pendingNext = null;
        rt.pendingSvgFile = null;
        pendingAssetUrl = null;
      }
      clearSwapVisibilityRescueTimer();
      notifyVisualSettlement(next.__clawdVisualRequest, "failed", {
        actualFile: rt.currentDisplayedSvg || null,
        channel: "img",
        verified: false,
      });
      if (typeof options.onError === "function") options.onError(reason);
    };
    next.addEventListener("error", () => failImageSwap("image-load-error"), { once: true });
    // Cache-bust query param: Chromium reuses the SVG document (and its CSS
    // animation timeline) across <img> elements pointing at the same URL, so
    // one-shot animations (`animation: foo 3.2s 1 forwards`) that already ran
    // once would reappear stuck on their last frame on subsequent loads —
    // the user sees a static pet instead of the entry animation. Appending
    // a timestamp plus monotonic sequence forces a fresh SVG document & fresh
    // animation start each swap, even when several swaps happen in the same
    // millisecond. Infinite animations are unaffected (they look identical
    // either way). Load time stays ~0ms since the file itself is still in the
    // HTTP cache; only the in-memory SVG document is rebuilt.
    const cacheBust = `${Date.now()}-${++_imgCacheBustSeq}`;
    next.src = `${url}${url.includes("?") ? "&" : "?"}_t=${cacheBust}`;
    mediaLayer.appendChild(next);
    rt.pendingNext = next;
    scheduleSwapVisibilityRescue(swapToken, file, state);
    // A timed-out image is not verified and must never replace the visible
    // element merely to force progress.
    next.__clawdImageLoadTimer = setTimeout(() => {
      if (rt.pendingNext !== next) return;
      if (next.__clawdWaitingForAccessory) return;
      failImageSwap("image-load-timeout");
    }, SWAP_LOAD_FALLBACK_MS);
  }
}

function renderStateFile(requestOrState, legacySvg) {
  const visualRequest = normalizeVisualRequest(requestOrState);
  if (requestOrState && typeof requestOrState === "object" && !visualRequest) {
    try {
      console.warn("Clawd: ignored malformed visual request");
    } catch {}
    return;
  }
  const state = visualRequest ? visualRequest.displayState : requestOrState;
  const svg = visualRequest ? visualRequest.file : legacySvg;
  // Main process state change → cancel any active click reaction
  cancelReaction();
  // Track the latest state name so the Kimi permission pulse can re-trigger
  // swapToFile() with the matching state for eye-tracking decisions.
  rt.currentState = state;
  const requestedSvg = svg;
  const lowPowerStaticImageOverride = resolveLowPowerStaticImageOverride(state, requestedSvg);
  const effectiveSvg = lowPowerStaticImageOverride || requestedSvg;
  noteLowPowerActivity();

  // ── Roam state: add walk animation class for visual movement ──
  // When the pet is roaming (free-roam mode), add a CSS animation to simulate
  // walking even if the theme doesn't have a dedicated roam SVG. The animation
  // is a subtle horizontal bob that makes the idle SVG look like it's walking.
  // Themes with a dedicated roam visual animate themselves — no bob on top.
  if (container) {
    container.classList.toggle("roam-walk", state === "roam" && !rt._hasRoamVisual);
  }

  if (!shouldUseCloudlingPointerBridge(state, effectiveSvg)) {
    clearCloudlingPointerBridge();
  }

  // Dedup only when the same file resolves to the same asset URL. Imported
  // Codex Pet themes reuse filenames, so filename-only dedup can keep showing
  // the previous theme until a drag/click forces a different animation.
  // biome-ignore format: exact source-text assertion in test/renderer-low-power.test.js
  const desiredObjectChannel = lowPowerStaticImageOverride ? false : needsObjectChannel(state, effectiveSvg);
  const desiredAssetUrl = getAssetUrl(effectiveSvg);
  const alreadyDisplayed =
    rt.clawdEl &&
    rt.clawdEl.isConnected &&
    rt.currentDisplayedSvg === effectiveSvg &&
    currentDisplayedAssetUrl === desiredAssetUrl;
  const displayedChannelMatches =
    !alreadyDisplayed || (rt.clawdEl.tagName === "OBJECT") === desiredObjectChannel;
  const alreadyPending =
    rt.pendingSvgFile === effectiveSvg && rt.pendingNext && pendingAssetUrl === desiredAssetUrl;
  const pendingChannelMatches =
    !alreadyPending || (rt.pendingNext.tagName === "OBJECT") === desiredObjectChannel;

  if (alreadyPending && !pendingChannelMatches) {
    cancelPendingSwap("channel-mismatch", { retainedRequest: visualRequest });
  }

  // A request that returns to the currently displayed file is terminal now,
  // but an older different-file load may still be pending. Cancel that load
  // before acknowledging the displayed request; otherwise its later load
  // event can overwrite the visual after the `already-displayed` ACK.
  if (
    alreadyDisplayed &&
    displayedChannelMatches &&
    rt.pendingNext &&
    !(alreadyPending && pendingChannelMatches)
  ) {
    cancelPendingSwap("superseded");
  }

  // A new cue can intentionally replay the same file (compaction completion
  // after PreCompact). Give it a fresh timeline and normal settlement ACK.
  if (
    !visualRequest?.restartAnimation &&
    ((alreadyDisplayed && displayedChannelMatches) || (alreadyPending && pendingChannelMatches))
  ) {
    // Same file, no swap — but the flip is state-dependent (mini flip vs roam
    // heading), so re-apply it for the incoming state. E.g. a leftward roam
    // entering mini pre-entry reuses the same crabwalk asset; without this the
    // roam mirror would leak into the mini entry (and vice versa).
    if (alreadyDisplayed) {
      rt.currentDisplayedState = state;
      applyMiniFlip(rt.clawdEl, state);
      refreshAccessoryLayout();
    }
    if (alreadyPending && pendingChannelMatches) {
      // The file/channel can be reused while its state-dependent presentation
      // cannot. Retarget the pending commit so its eventual direction,
      // attachment descriptor, layout, and eye-tracking decision all use the
      // newest state rather than the state captured when loading began.
      rt.pendingNext.__clawdPendingState = state;
      rt.pendingNext.__clawdVisualRequest = visualRequest;
      applyObjectScaleStyle(rt.pendingNext, effectiveSvg, state);
    }
    if (alreadyDisplayed) {
      if (tracksEyesForFile(state, effectiveSvg) && !rt.eyeTarget && !rt._trackingLayers) {
        if (rt.clawdEl.tagName === "OBJECT") attachEyeTracking(rt.clawdEl);
      } else if (!tracksEyesForFile(state, effectiveSvg)) {
        detachEyeTracking();
      }
      if (shouldUseCloudlingPointerBridge(state, effectiveSvg) && rt.lastCloudlingPointerPayload) {
        applyCloudlingPointerBridge(rt.lastCloudlingPointerPayload);
      }
      scheduleLowPowerIdlePause();
    }
    rt.currentIdleSvg = effectiveSvg;
    if (alreadyDisplayed) {
      const channel = rt.clawdEl.tagName === "OBJECT" ? "object" : "img";
      notifyVisualSettlement(
        visualRequest,
        effectiveSvg === visualRequest?.file ? "already-displayed" : "fallback",
        {
          actualFile: effectiveSvg,
          channel,
          verified: true,
        }
      );
    }
    return;
  }

  // Different file — cancel pending, detach, and swap
  cancelPendingSwap("superseded", { retainedRequest: visualRequest });
  detachEyeTracking();

  swapToFile(effectiveSvg, state, lowPowerStaticImageOverride ? false : undefined, {
    visualRequest,
    fallbackFromObject: !!lowPowerStaticImageOverride,
  });
  rt.currentIdleSvg = effectiveSvg;
}

// --- State change → switch animation (preload + instant swap) ---
window.electronAPI.onStateChange((requestOrState, legacySvg) => {
  renderStateFile(requestOrState, legacySvg);
});

if (window.electronAPI && typeof window.electronAPI.onRoamHeading === "function") {
  window.electronAPI.onRoamHeading((headingLeft) => {
    rt._roamHeadingLeft = !!headingLeft;
    // Re-apply in place: consecutive walks reuse the displayed roam visual
    // without a swap, and if this message lands after the state-change (IPC
    // order across channels is not contractual) the flip captured at IMG
    // creation is stale — refresh both the on-screen and the pending element.
    applyMiniFlip(rt.clawdEl, rt.currentState);
  });
}

if (window.electronAPI && typeof window.electronAPI.onPetScreenSide === "function") {
  window.electronAPI.onPetScreenSide((onRight) => {
    rt._petOnRightSide = !!onRight;
    applyMiniFlip(rt.clawdEl, rt.currentState);
  });
}

function handleReducedMotionChange() {
  samplingPower.syncReducedMotion();
  if (
    isReducedMotionActive() &&
    rt.clawdEl &&
    rt.clawdEl.tagName === "IMG" &&
    rt.currentDisplayedSvg &&
    isSvgFile(rt.currentDisplayedSvg) &&
    !rt.pendingNext
  ) {
    swapToFile(rt.currentDisplayedSvg, rt.currentDisplayedState || rt.currentState, true);
  }
}

if (window.electronAPI && typeof window.electronAPI.onReducedMotionChange === "function") {
  window.electronAPI.onReducedMotionChange((enabled) => {
    rt.reducedMotion = !!enabled;
    handleReducedMotionChange();
  });
}

if (_reducedMotionMediaQuery) {
  const onOsReducedMotionChange = (event) => {
    _osReducedMotion = !!(event && "matches" in event
      ? event.matches
      : _reducedMotionMediaQuery.matches);
    handleReducedMotionChange();
  };
  if (typeof _reducedMotionMediaQuery.addEventListener === "function") {
    _reducedMotionMediaQuery.addEventListener("change", onOsReducedMotionChange);
  } else if (typeof _reducedMotionMediaQuery.addListener === "function") {
    _reducedMotionMediaQuery.addListener(onOsReducedMotionChange);
  }
}

for (const staticObj of [
  rt.clawdEl,
  accessoryEl,
  mouthAccessoryEl,
  document.getElementById("clawd-balls"),
]) {
  if (
    staticObj &&
    staticObj.tagName === "OBJECT" &&
    typeof staticObj.addEventListener === "function"
  ) {
    staticObj.addEventListener("load", () => {
      samplingPower.applyReducedMotionToObject(staticObj);
    });
  }
}
if (isReducedMotionActive()) {
  samplingPower.syncReducedMotion();
}

// --- Initial frame: always go through swapToFile so the right channel and theme scaling apply ---
if (!rt.currentDisplayedSvg && rt._initialIdleSvg) {
  rt.currentIdleSvg = rt._initialIdleSvg;
  swapToFile(rt._initialIdleSvg, "idle");
}
