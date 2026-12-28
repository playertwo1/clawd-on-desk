"use strict";

(function initRendererSamplingPower(globalScope) {
  const LOW_POWER_IDLE_PAUSE_MS = 5000;
  const DISCRETE_SAMPLING_RETRY_MS = 16;
  const DISCRETE_SAMPLING_MAX_RETRIES = 60;
  const LOW_POWER_PAUSE_STYLE_ID = "clawd-low-power-pause-svg";
  const REDUCED_MOTION_PAUSE_STYLE_ID = "clawd-reduced-motion-pause-svg";
  const DEEP_SLEEP_PAUSE_STATES = new Set(["collapsing", "sleeping"]);
  const LOW_POWER_OPTIONAL_PAUSE_STATES = new Set(["idle", "mini-idle", "dozing"]);
  const LOW_POWER_BOUNDARY_EPSILON_MS = 80;
  const ACCESSORY_SLOT_NAMES = Object.freeze(["head", "mouth"]);
  const ACCESSORY_SMIL_RATE = 12;

  function create(deps = {}) {
    const { rt, refreshAccessoryLayout } = deps;
    const discreteSampledDocuments = new WeakSet();
    const discreteSamplingFollowByDocument = new WeakMap();
    const displayScaleZoomByDocument = new WeakMap();
    let lowPowerIdlePauseTimer = null;
    let lowPowerSvgPaused = false;

    function getObjectSvgRoot(objectEl) {
      if (!objectEl || objectEl.tagName !== "OBJECT") return null;
      try {
        const svgDoc = objectEl.contentDocument;
        return svgDoc ? svgDoc.documentElement : null;
      } catch {
        return null;
      }
    }

    function getCurrentSvgRoot() {
      return getObjectSvgRoot(rt.clawdEl);
    }

    function isReducedMotionActive() {
      return typeof rt.isReducedMotionActive === "function" ? !!rt.isReducedMotionActive() : false;
    }

    function hasReducedMotionPauseStyle(root = getCurrentSvgRoot()) {
      if (!root) return false;
      try {
        const svgDoc = root.ownerDocument;
        return !!(svgDoc && svgDoc.getElementById(REDUCED_MOTION_PAUSE_STYLE_ID));
      } catch {
        return false;
      }
    }

    function setSvgRootReducedMotionPaused(root, paused) {
      if (!root) return false;
      try {
        const svgDoc = root.ownerDocument;
        const existingStyle = svgDoc && svgDoc.getElementById(REDUCED_MOTION_PAUSE_STYLE_ID);
        if (paused) {
          if (!existingStyle && svgDoc) {
            const style = svgDoc.createElementNS("http://www.w3.org/2000/svg", "style");
            style.id = REDUCED_MOTION_PAUSE_STYLE_ID;
            style.textContent = `
              *, *::before, *::after {
                animation-play-state: paused !important;
                animation-duration: 0.01ms !important;
                animation-iteration-count: 1 !important;
                transition-property: none !important;
                transition-duration: 0s !important;
              }
            `;
            root.appendChild(style);
          }
          if (typeof root.pauseAnimations === "function") root.pauseAnimations();
        } else {
          if (existingStyle) {
            existingStyle.remove();
            if (!hasLowPowerPauseStyle(root) && typeof root.unpauseAnimations === "function") {
              root.unpauseAnimations();
            }
          }
        }
        return true;
      } catch {
        return false;
      }
    }

    function setSvgRootLowPowerPaused(root, paused) {
      if (!root) return false;
      try {
        const svgDoc = root.ownerDocument;
        const existingStyle = svgDoc && svgDoc.getElementById(LOW_POWER_PAUSE_STYLE_ID);
        if (paused) {
          if (!existingStyle && svgDoc) {
            const style = svgDoc.createElementNS("http://www.w3.org/2000/svg", "style");
            style.id = LOW_POWER_PAUSE_STYLE_ID;
            style.textContent = `
              *, *::before, *::after {
                animation-play-state: paused !important;
                transition-property: none !important;
              }
            `;
            root.appendChild(style);
          }
          if (typeof root.pauseAnimations === "function") root.pauseAnimations();
        } else {
          if (existingStyle) existingStyle.remove();
          if (
            !hasReducedMotionPauseStyle(root) &&
            !isReducedMotionActive() &&
            typeof root.unpauseAnimations === "function"
          ) {
            root.unpauseAnimations();
          }
        }
        return true;
      } catch {
        return false;
      }
    }

    function stopAccessorySmilClock(slot) {
      if (slot.smilTimer == null) return;
      clearInterval(slot.smilTimer);
      slot.smilTimer = null;
    }

    function startAccessorySmilClock(slot, root) {
      stopAccessorySmilClock(slot);
      try {
        if (!root.querySelectorAll("animate, animateTransform, animateMotion, set").length) return;
        root.pauseAnimations();
        // SVG time is single precision; accumulating small steps loses time as
        // the document ages. A fresh anchor also excludes time spent hidden.
        const anchorTime = root.getCurrentTime();
        const anchorNow = performance.now();
        slot.smilTimer = setInterval(() => {
          try {
            root.setCurrentTime(anchorTime + (performance.now() - anchorNow) / 1000);
          } catch {
            stopAccessorySmilClock(slot);
          }
        }, 1000 / ACCESSORY_SMIL_RATE);
      } catch {
        stopAccessorySmilClock(slot);
      }
    }

    function setAccessorySvgLowPowerPaused(slotName, paused) {
      const slot = deps.getAccessorySlot(slotName);
      if (!slot || !slot.element || slot.element.tagName !== "OBJECT") return false;
      const root = getObjectSvgRoot(slot.element);
      if (!root) {
        stopAccessorySmilClock(slot);
        return false;
      }
      const next = !!paused;
      const reduced = isReducedMotionActive();
      setSvgRootReducedMotionPaused(root, reduced);
      if (slot.pausedRoot === root && slot.documentPaused === next) {
        if (reduced) stopAccessorySmilClock(slot);
        return true;
      }
      if (!setSvgRootLowPowerPaused(root, next)) return false;
      slot.pausedRoot = root;
      slot.documentPaused = next;
      if (next || reduced) stopAccessorySmilClock(slot);
      else startAccessorySmilClock(slot, root);
      return true;
    }

    function applyReducedMotionToObject(objectEl) {
      const root = getObjectSvgRoot(objectEl);
      if (!root) return false;
      const active = isReducedMotionActive();
      return setSvgRootReducedMotionPaused(root, active);
    }

    function syncReducedMotion() {
      const active = isReducedMotionActive();
      applyReducedMotionToObject(rt.clawdEl);
      if (typeof document !== "undefined" && typeof document.getElementById === "function") {
        applyReducedMotionToObject(document.getElementById("clawd-balls"));
      }
      for (const slotName of ACCESSORY_SLOT_NAMES) {
        const slot = deps.getAccessorySlot ? deps.getAccessorySlot(slotName) : null;
        if (!slot || !slot.element || slot.element.tagName !== "OBJECT") continue;
        const root = getObjectSvgRoot(slot.element);
        if (root) {
          setSvgRootReducedMotionPaused(root, active);
        }
        if (active) {
          stopAccessorySmilClock(slot);
        } else if (
          root &&
          !slot.documentPaused &&
          !rt.petHidden &&
          slot.element.style.display !== "none"
        ) {
          startAccessorySmilClock(slot, root);
        }
      }
      setCurrentScriptedSvgLowPowerPaused(active || lowPowerSvgPaused);
      return active;
    }

    function syncAccessorySvgLowPowerPaused(paused) {
      for (const slotName of ACCESSORY_SLOT_NAMES) {
        const slot = deps.getAccessorySlot(slotName);
        const hidden = !!(slot && slot.element && slot.element.style.display === "none");
        setAccessorySvgLowPowerPaused(slotName, paused || rt.petHidden || hidden);
      }
    }

    function setCurrentScriptedSvgLowPowerPaused(paused) {
      const target = rt.clawdEl;
      if (!target || target.tagName !== "OBJECT") return;
      try {
        const fn = target.contentWindow && target.contentWindow.__clawdSetLowPowerPaused;
        if (typeof fn === "function") fn(!!paused || isReducedMotionActive());
      } catch {}
    }

    function shouldPauseAnimationsForState(state) {
      return (
        DEEP_SLEEP_PAUSE_STATES.has(state) ||
        (rt.lowPowerIdleMode && LOW_POWER_OPTIONAL_PAUSE_STATES.has(state))
      );
    }

    function shouldPauseForLowPower() {
      if (rt.isReacting || rt.isDragReacting) return false;
      return shouldPauseAnimationsForState(rt.currentState);
    }

    function shouldSuppressPassiveTrackingForLowPower() {
      return lowPowerSvgPaused && shouldPauseForLowPower();
    }

    function setLowPowerSvgPaused(paused) {
      const next = !!paused;
      if (lowPowerSvgPaused === next) return;
      lowPowerSvgPaused = next;
      rt.lowPowerSvgPaused = next;
      // biome-ignore format: exact source-text assertion in test/renderer-low-power.test.js
      if (next) {
        deps.cancelLayerAnimLoop();
        for (const slotName of ACCESSORY_SLOT_NAMES) deps.cancelAccessoryFollow(slotName);
        deps.cancelJugglingFrontLoop();
      } else {
    refreshAccessoryLayout();
  }
      syncAccessorySvgLowPowerPaused(next);
      if (window.electronAPI && typeof window.electronAPI.setLowPowerIdlePaused === "function") {
        window.electronAPI.setLowPowerIdlePaused(next);
      }
    }

    function getLowPowerAnimationBoundaryDelayMs(root) {
      if (!root || typeof root.getAnimations !== "function") return 0;
      let animations = [];
      try {
        animations = root.getAnimations({ subtree: true });
      } catch {
        return 0;
      }

      let delayMs = 0;
      for (const animation of animations) {
        if (!animation || animation.playState === "paused" || animation.playState === "finished")
          continue;
        const effect = animation.effect;
        if (!effect || typeof effect.getComputedTiming !== "function") continue;

        let timing = null;
        try {
          timing = effect.getComputedTiming();
        } catch {
          continue;
        }
        if (!timing) continue;

        const localTime = Number.isFinite(timing.localTime)
          ? timing.localTime
          : Number.isFinite(animation.currentTime)
            ? animation.currentTime
            : null;
        if (!Number.isFinite(localTime) || localTime < 0) continue;

        // endTime is the end of the whole effect and already includes any delay;
        // activeDuration alone would undercount a delayed animation and pause it
        // mid-tail.
        if (Number.isFinite(timing.endTime) && timing.endTime > localTime) {
          delayMs = Math.max(delayMs, timing.endTime - localTime);
          continue;
        }

        const activeDuration = Number.isFinite(timing.activeDuration)
          ? timing.activeDuration
          : Number.isFinite(timing.endTime)
            ? timing.endTime
            : null;
        if (Number.isFinite(activeDuration) && activeDuration > localTime) {
          delayMs = Math.max(delayMs, activeDuration - localTime);
          continue;
        }

        const delay = Number.isFinite(timing.delay) ? timing.delay : 0;
        // An infinite animation still waiting out its delay has no loop boundary;
        // its next meaningful boundary is the end of that delay.
        if (delay > 0 && localTime < delay) {
          delayMs = Math.max(delayMs, delay - localTime);
          continue;
        }

        const duration = Number.isFinite(timing.duration) ? timing.duration : null;
        if (!Number.isFinite(duration) || duration <= 0) continue;

        let direction = timing.direction || "";
        try {
          const rawTiming = typeof effect.getTiming === "function" ? effect.getTiming() : null;
          if (rawTiming && rawTiming.direction) direction = rawTiming.direction;
        } catch {}
        const loopDuration =
          duration * (direction === "alternate" || direction === "alternate-reverse" ? 2 : 1);
        const progress = localTime % loopDuration;
        const remaining = progress <= LOW_POWER_BOUNDARY_EPSILON_MS ? 0 : loopDuration - progress;
        delayMs = Math.max(delayMs, remaining);
      }
      return delayMs > LOW_POWER_BOUNDARY_EPSILON_MS ? Math.ceil(delayMs) : 0;
    }

    function pauseCurrentSvgForLowPower({ waitForBoundary = false } = {}) {
      if (!shouldPauseForLowPower()) return;
      const root = getCurrentSvgRoot();
      if (root && waitForBoundary) {
        const delayMs = getLowPowerAnimationBoundaryDelayMs(root);
        if (delayMs > 0) {
          lowPowerIdlePauseTimer = setTimeout(() => {
            lowPowerIdlePauseTimer = null;
            pauseCurrentSvgForLowPower();
          }, delayMs);
          return;
        }
      }
      setSvgRootLowPowerPaused(root, true);
      setCurrentScriptedSvgLowPowerPaused(true);
      setLowPowerSvgPaused(true);
    }

    function resumeCurrentSvgForLowPower() {
      if (lowPowerIdlePauseTimer) {
        clearTimeout(lowPowerIdlePauseTimer);
        lowPowerIdlePauseTimer = null;
      }
      const root = getCurrentSvgRoot();
      setSvgRootLowPowerPaused(root, false);
      setCurrentScriptedSvgLowPowerPaused(false);
      setLowPowerSvgPaused(false);
    }

    function hasLowPowerPauseStyle(root = getCurrentSvgRoot()) {
      if (!root) return false;
      try {
        const svgDoc = root.ownerDocument;
        return !!(svgDoc && svgDoc.getElementById(LOW_POWER_PAUSE_STYLE_ID));
      } catch {
        return false;
      }
    }

    function scheduleLowPowerIdlePause() {
      if (lowPowerIdlePauseTimer) {
        clearTimeout(lowPowerIdlePauseTimer);
        lowPowerIdlePauseTimer = null;
      }
      if (!shouldPauseForLowPower()) {
        resumeCurrentSvgForLowPower();
        return;
      }
      lowPowerIdlePauseTimer = setTimeout(() => {
        lowPowerIdlePauseTimer = null;
        pauseCurrentSvgForLowPower({ waitForBoundary: true });
      }, LOW_POWER_IDLE_PAUSE_MS);
    }

    function noteLowPowerActivity() {
      // Cheap path for the default configuration: nothing is paused and the
      // current state has no mandatory pause, so there is nothing to reschedule.
      if (!shouldPauseForLowPower() && !lowPowerSvgPaused) return;
      if (lowPowerSvgPaused) {
        resumeCurrentSvgForLowPower();
      }
      scheduleLowPowerIdlePause();
    }

    function setLowPowerIdleMode(enabled) {
      rt.lowPowerIdleMode = !!enabled;
      // Re-evaluate either way: turning the switch off must still keep deep sleep
      // paused, while optional idle states resume.
      scheduleLowPowerIdlePause();
    }

    if (window.electronAPI && typeof window.electronAPI.onLowPowerIdleModeChange === "function") {
      window.electronAPI.onLowPowerIdleModeChange(setLowPowerIdleMode);
    }
    if (window.electronAPI && typeof window.electronAPI.onPetHiddenChange === "function") {
      window.electronAPI.onPetHiddenChange((hidden) => {
        const next = !!hidden;
        document.documentElement.classList.toggle("pet-hidden", next);
        if (rt.petHidden === next) return;
        rt.petHidden = next;
        if (next) {
          for (const slotName of ACCESSORY_SLOT_NAMES) deps.cancelAccessoryFollow(slotName);
          deps.cancelJugglingFrontLoop();
        } else {
          refreshAccessoryLayout();
        }
        deps.syncAccessorySvgLowPowerPaused(lowPowerSvgPaused);
      });
    }

    function resolveLowPowerStaticImageOverride(state, file) {
      // Scripted SVGs cannot be stopped by the CSS pause injection, so deep sleep
      // needs its static substitute even when low-power idle mode is off.
      if (!shouldPauseAnimationsForState(state)) return null;
      const override = rt._lowPowerStaticImageOverrides && rt._lowPowerStaticImageOverrides[state];
      if (!override || override.from !== file || !override.to) return null;
      return override.to;
    }

    function computeDiscreteSamplingTiming({ durationMs, delayMs }, rate) {
      const gridMs = 1000 / rate;
      const steps = Math.max(1, Math.round(durationMs / gridMs));
      const delay = Number.isFinite(delayMs) ? delayMs : 0;
      return {
        durationMs: steps * gridMs,
        delayMs: Math.round(delay / gridMs) * gridMs,
        steps,
      };
    }

    function isCssAnimation(animation, contentWindow) {
      const CSSAnimationCtor = contentWindow && contentWindow.CSSAnimation;
      return typeof CSSAnimationCtor === "function" && animation instanceof CSSAnimationCtor;
    }

    /**
     * A CSSAnimation that loops forever is the only thing worth sampling. One-shot
     * animations (sleep-collapse, transitions) finish long before the cap pays off,
     * and changing their duration would move the moment they land. Cursor-follow
     * transitions are returned by getAnimations() too, which is why the constructor
     * check matters more than the shape of the effect.
     */
    function readSampleableAnimation(animation, contentWindow) {
      if (!animation || !animation.effect) return null;
      const effect = animation.effect;
      if (
        typeof effect.getComputedTiming !== "function" ||
        typeof effect.updateTiming !== "function"
      ) {
        return null;
      }
      if (!isCssAnimation(animation, contentWindow)) return null;
      if (animation.playState !== "running") return null;
      if (animation.playbackRate !== 1) return null;

      let timing = null;
      try {
        timing = effect.getComputedTiming();
      } catch {
        return null;
      }
      // iterationStart belongs to EffectTiming, not Animation; a non-zero start
      // offset breaks the phase assumption behind the shared grid.
      if (!timing) return null;
      if (timing.iterationStart !== 0 && timing.iterationStart !== undefined) return null;
      // Only infinite loops share a document-wide cadence. Scheduled animations
      // still have iterations set from their CSS, even while pending.
      if (timing.iterations !== Infinity) return null;
      if (!Number.isFinite(timing.duration) || timing.duration <= 0) return null;
      return {
        animation,
        durationMs: timing.duration,
        delayMs: Number.isFinite(timing.delay) ? timing.delay : 0,
      };
    }

    /**
     * A one-shot CSS animation cannot join the shared grid: snapping its duration
     * would move the moment it lands. It still moves the picture, so accessory
     * following stays on every frame until it reports `finished`. Initially paused
     * animations are excluded because they may be started later.
     */
    function readOneShotAnimation(animation, contentWindow) {
      if (!animation || !animation.effect) return null;
      if (!isCssAnimation(animation, contentWindow)) return null;
      if (animation.playState !== "running" && animation.playState !== "finished") return null;
      let timing = null;
      try {
        timing = animation.effect.getComputedTiming();
      } catch {
        return null;
      }
      if (!timing || !Number.isFinite(timing.iterations)) return null;
      return animation;
    }

    /**
     * Rewrite every sampleable animation onto one grid and one start time.
     * Pending animations have no startTime yet; their ready promise is awaited and
     * the identity check runs again before touching them, because the document may
     * have been replaced while they were coming up.
     */
    function alignDiscreteSamplingAnimations(animations, contentWindow, rate, isStillCurrent) {
      const sampleable = [];
      const oneShots = [];
      for (const animation of animations) {
        const entry = readSampleableAnimation(animation, contentWindow);
        if (entry) {
          sampleable.push(entry);
          continue;
        }
        const oneShot = readOneShotAnimation(animation, contentWindow);
        if (oneShot) oneShots.push(oneShot);
      }
      if (!sampleable.length) return;

      const currentStarts = sampleable
        .map(({ animation }) => animation.startTime)
        .filter((value) => Number.isFinite(value));
      let commonStartTime = currentStarts.length ? Math.min(...currentStarts) : null;

      for (const { animation, durationMs, delayMs } of sampleable) {
        const next = computeDiscreteSamplingTiming({ durationMs, delayMs }, rate);
        try {
          animation.effect.updateTiming({
            duration: next.durationMs,
            delay: next.delayMs,
            easing: `steps(${next.steps}, end)`,
          });
        } catch {}
      }

      for (const { animation } of sampleable) {
        const applyStartTime = () => {
          if (!isStillCurrent()) return;
          // Writing a start time to a paused animation clears its hold time and
          // restarts it, so a pause that happened while ready was pending wins.
          if (animation.playState !== "running") return;
          if (commonStartTime === null && Number.isFinite(animation.startTime)) {
            // No animation had a usable start time when the pass began; the first
            // one to come up defines the shared origin for the rest.
            commonStartTime = animation.startTime;
          }
          if (commonStartTime === null) return;
          try {
            animation.startTime = commonStartTime;
          } catch {}
        };

        if (Number.isFinite(animation.startTime)) {
          applyStartTime();
          continue;
        }
        let ready = null;
        try {
          ready = animation.ready;
        } catch {
          ready = null;
        }
        if (ready && typeof ready.then === "function") {
          ready.then(applyStartTime, () => {});
        }
      }
      // A document whose remaining animations are all one-shot may still follow the
      // grid once they finish. Anything else the sampler leaves alone can move
      // between grid points at any time, so it keeps the document on every frame.
      if (sampleable.length + oneShots.length !== animations.length) return null;
      return { animation: sampleable[0].animation, oneShots };
    }

    /**
     * Chromium only runs an SVG child's transform animation on the compositor when
     * its effective zoom is exactly 1 (crbug.com/1186312), and the display scale
     * counts towards that zoom. On any screen that isn't at 100% the animations
     * fall back to the main thread, which then wakes on every display refresh no
     * matter how few visual changes sampling leaves. A root zoom of
     * 1 / devicePixelRatio cancels the scale, and the viewBox keeps the picture the
     * same size. Without a viewBox the picture would shrink, so such a document
     * stays on the main thread.
     */
    function cancelDisplayScaleForCompositor(svgDoc) {
      const scale = window.devicePixelRatio;
      if (!(scale > 0) || scale === 1) return;
      const root = svgDoc.documentElement;
      if (!root || root.localName !== "svg" || !root.hasAttribute("viewBox")) return;
      const zoom = 1 / scale;
      root.style.zoom = String(zoom);
      // Transforms that already painted keep the form the main thread uses, and
      // would rotate about the SVG origin once composited. The document may have
      // painted before its load event, so always rebuild its layout tree.
      const display = root.style.display;
      root.style.display = "none";
      void root.getBoundingClientRect();
      root.style.display = display;
      displayScaleZoomByDocument.set(svgDoc, zoom);
    }

    /**
     * Give a document-backed SVG at most `rate` visual changes per second by
     * snapping each of its infinite CSS animations onto a shared 1/rate-second grid
     * (see computeDiscreteSamplingTiming). This ceiling holds only while every
     * continuous visual change comes from aligned animations: finite entrances,
     * cursor-follow transitions, scripted and SMIL animation are not covered.
     * Only files the theme opts into via
     * rendering.discreteSampling are touched, and only on the <object> channel (an
     * <img> playback exposes no contentDocument). SMIL animations are not CSS
     * animations and are deliberately out of scope. Display scale is cancelled
     * here too: sampling only saves main-thread work while animations composite.
     *
     * The contentDocument can still be transiently null at the commit point, so the
     * synchronous first attempt plus at most DISCRETE_SAMPLING_MAX_RETRIES retries
     * wait for this exact OBJECT element and file. Retries live only while that
     * element is still the displayed, connected object for the file: a successful
     * swap changes clawdEl, releasing the element disconnects it, and a failed or
     * cancelled swap simply leaves the old object in place with its retry intact.
     * Each document is aligned at most once. Sampling stays best-effort: if the
     * document never arrives we stop quietly.
     */
    function applyDiscreteSampling(objectEl, file) {
      const rate = rt._discreteSampling.get(file);
      if (!rate || !objectEl || objectEl.tagName !== "OBJECT") return;

      const trySample = (attempt) => {
        // Bind the retry to the element that was committed. A newer committed
        // object, a different displayed file, or a released element silently
        // retires it; a failed/cancelled swap keeps the same element on screen and
        // therefore keeps this retry alive.
        if (rt.clawdEl !== objectEl || rt.currentDisplayedSvg !== file || !objectEl.isConnected)
          return;

        let contentDocument = null;
        try {
          contentDocument = objectEl.contentDocument;
        } catch {
          contentDocument = null;
        }
        if (!contentDocument || typeof contentDocument.getAnimations !== "function") {
          if (attempt < DISCRETE_SAMPLING_MAX_RETRIES) {
            setTimeout(() => trySample(attempt + 1), DISCRETE_SAMPLING_RETRY_MS);
          } else {
            console.warn("Timed out waiting for SVG document to apply discrete sampling");
          }
          return;
        }

        if (discreteSampledDocuments.has(contentDocument)) return;

        let contentWindow = null;
        try {
          contentWindow = objectEl.contentWindow;
        } catch {
          contentWindow = null;
        }
        // Without a window we cannot prove which realm the animations belong to,
        // so leave the document unmarked and let a later commit try again.
        if (!contentWindow) return;

        let animations = [];
        try {
          // Before reading them: the rebuild replaces the document's animations.
          cancelDisplayScaleForCompositor(contentDocument);
          animations = contentDocument.getAnimations();
        } catch {
          return;
        }
        discreteSampledDocuments.add(contentDocument);

        const isSameDocument = () => {
          if (rt.clawdEl !== objectEl || rt.currentDisplayedSvg !== file || !objectEl.isConnected) {
            return false;
          }
          try {
            return objectEl.contentDocument === contentDocument;
          } catch {
            return false;
          }
        };

        const sampled = alignDiscreteSamplingAnimations(
          animations,
          contentWindow,
          rate,
          isSameDocument
        );
        if (sampled) {
          discreteSamplingFollowByDocument.set(contentDocument, {
            animation: sampled.animation,
            oneShots: sampled.oneShots,
            stepMs: 1000 / rate,
          });
        }
      };

      trySample(0);
    }

    /**
     * Swap to a new animation file.
     * @param {string} file - animation filename
     * @param {string|null} state - current state name (for eye tracking decision)
     * @param {boolean} [useObjectChannel] - force object channel (true), img (false), or auto (undefined)
     */
    // Fade out an element and remove it after the transition completes

    return {
      discreteSampledDocuments,
      discreteSamplingFollowByDocument,
      displayScaleZoomByDocument,
      getObjectSvgRoot,
      getCurrentSvgRoot,
      hasLowPowerPauseStyle,
      hasReducedMotionPauseStyle,
      setSvgRootReducedMotionPaused,
      applyReducedMotionToObject,
      syncReducedMotion,
      shouldPauseAnimationsForState,
      shouldPauseForLowPower,
      shouldSuppressPassiveTrackingForLowPower,
      setAccessorySvgLowPowerPaused,
      syncAccessorySvgLowPowerPaused,
      setLowPowerSvgPaused,
      pauseCurrentSvgForLowPower,
      resumeCurrentSvgForLowPower,
      getLowPowerAnimationBoundaryDelayMs,
      scheduleLowPowerIdlePause,
      noteLowPowerActivity,
      setLowPowerIdleMode,
      resolveLowPowerStaticImageOverride,
      computeDiscreteSamplingTiming,
      isCssAnimation,
      readSampleableAnimation,
      readOneShotAnimation,
      alignDiscreteSamplingAnimations,
      cancelDisplayScaleForCompositor,
      applyDiscreteSampling,
    };
  }

  globalScope.ClawdRendererSamplingPower = { create };
})(typeof globalThis !== "undefined" ? globalThis : window);
