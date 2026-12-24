"use strict";

(function initRendererRecovery(root) {
  const EYE_ATTACH_RETRY_MS = 16;
  const EYE_ATTACH_MAX_ATTEMPTS = 60;
  const DISPLAY_SCALE_RELOAD_DEBOUNCE_MS = 400;
  const WAKE_OBJECT_RELOAD_RETRIES = 1;

  function create(deps = {}) {
    const { rt, clipLayer, displayScaleZoomByDocument } = deps;
    let swapVisibilityRescueTimer = null;
    let displayScaleReloadTimer = null;
    let lastSystemWakeId = null;
    let lastSystemWakeStatus = null;
    let queuedSystemWakePayload = null;
    let queuedSystemWakeReplayTimer = null;

    function normalizeVisualRequest(value) {
      if (!value || typeof value !== "object") return null;
      if (
        (value.themeId !== null && typeof value.themeId !== "string") ||
        typeof value.logicalState !== "string" ||
        typeof value.displayState !== "string" ||
        typeof value.file !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(value.file) ||
        typeof value.source !== "string" ||
        !Number.isSafeInteger(value.visualGeneration) ||
        value.visualGeneration <= 0
      )
        return null;
      return Object.freeze({
        themeId: value.themeId,
        logicalState: value.logicalState,
        displayState: value.displayState,
        file: value.file,
        source: value.source,
        visualGeneration: value.visualGeneration,
        ...(value.restartAnimation === true ? { restartAnimation: true } : {}),
      });
    }

    const settledVisualGenerations = new Set();
    function notifyVisualSettlement(request, outcome, options = {}) {
      if (!request || settledVisualGenerations.has(request.visualGeneration)) return false;
      if (!window.electronAPI || typeof window.electronAPI.notifyPetVisualSettled !== "function")
        return false;
      const channel = options.channel;
      if (!["object", "img", "bridge"].includes(channel)) return false;
      const actualFile = typeof options.actualFile === "string" ? options.actualFile : null;
      settledVisualGenerations.add(request.visualGeneration);
      while (settledVisualGenerations.size > 128) {
        settledVisualGenerations.delete(settledVisualGenerations.values().next().value);
      }
      window.electronAPI.notifyPetVisualSettled({
        themeId: request.themeId,
        displayState: request.displayState,
        requestedFile: request.file,
        actualFile,
        channel,
        verified: options.verified === true,
        visualGeneration: request.visualGeneration,
        outcome,
      });
      return true;
    }

    function settleSuccessfulVisual(request, actualFile, channel, options = {}) {
      if (!request) return false;
      const outcome =
        options.fallback === true || actualFile !== request.file ? "fallback" : "swapped";
      return notifyVisualSettlement(request, outcome, {
        actualFile,
        channel,
        verified: true,
      });
    }

    /**
     * Snap one animation's period and delay to the shared sampling grid.
     *
     * A per-animation `steps(round(D * rate))` does not cap the document: two loops
     * with different periods tick at different moments and the whole picture can
     * change on almost every compositor frame. Snapping both the duration and the
     * delay to 1/rate-second multiples puts every loop's jumps on the same clock,
     * so the document as a whole moves at most `rate` times per second.
     *
     * The period moves by at most half a grid step (20.8 ms at 24 Hz) once the
     * loop is at least half a grid step long; anything shorter, such as a 1 ms
     * loop at 24 Hz, is promoted to one full grid step (41.67 ms). That is why a
     * fast loop can sound different after it is declared for sampling.
     */

    function isVisiblyOpaque(el) {
      if (!el || !el.isConnected) return false;
      let opacity = 1;
      try {
        const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
        opacity = Number.parseFloat((style && style.opacity) || el.style.opacity || "1");
      } catch {
        opacity = Number.parseFloat(el.style.opacity || "1");
      }
      return !Number.isFinite(opacity) || opacity > 0.05;
    }

    function hasVisiblePetElement() {
      return deps.getPetMediaElements().some(isVisiblyOpaque);
    }

    function forceVisiblePetElement(el) {
      if (!el || !el.isConnected) return false;
      el.style.transition = "none";
      el.style.opacity = "1";
      return true;
    }

    function clearSwapVisibilityRescueTimer() {
      if (swapVisibilityRescueTimer) {
        clearTimeout(swapVisibilityRescueTimer);
        swapVisibilityRescueTimer = null;
      }
    }

    function getSwapVisibilityRescueDelay(file) {
      const fadeInMs = (rt._transitions[file] && rt._transitions[file].in) || 0;
      return Math.max(
        deps.SWAP_LOAD_FALLBACK_MS + deps.SWAP_VISIBILITY_RESCUE_BUFFER_MS,
        fadeInMs + deps.SWAP_VISIBILITY_RESCUE_BUFFER_MS
      );
    }

    function scheduleSwapVisibilityRescue(token, file, state) {
      clearSwapVisibilityRescueTimer();
      const timer = setTimeout(() => {
        if (swapVisibilityRescueTimer === timer) swapVisibilityRescueTimer = null;
        if (token !== rt.activeSwapToken) return;
        if (hasVisiblePetElement()) return;

        if (rt.pendingNext && rt.pendingSvgFile === file) {
          // A verified media load can remain pending solely while an accessory's
          // bounded waiter settles. Restarting here discards that progress.
          if (rt.pendingNext.__clawdWaitingForAccessory) return;
          forceImageChannelReload(file, getPendingSwapState(rt.pendingNext, state), true, {
            visualRequest: rt.pendingNext.__clawdVisualRequest || null,
          });
          return;
        }

        if (forceVisiblePetElement(rt.clawdEl)) return;
        forceImageChannelReload(file, state);
      }, getSwapVisibilityRescueDelay(file));
      swapVisibilityRescueTimer = timer;
    }

    function getPendingSwapState(next, fallbackState) {
      if (next && Object.hasOwn(next, "__clawdPendingState")) {
        return next.__clawdPendingState;
      }
      return fallbackState;
    }

    function forceImageChannelReload(file, state, allowImageFallback = true, options = {}) {
      if (!allowImageFallback) return false;
      if (!file) return false;
      console.warn("Clawd: animation stayed invisible; reloading through the image channel:", file);
      deps.swapToFile(file, state, false, {
        allowImageFallback: false,
        visualRequest: options.visualRequest || null,
        fallbackFromObject: true,
        onReady: options.onReady,
        onError: options.onError,
      });
      return true;
    }

    function waitForWakeEyeTrackingReady(callback, attempt = 0) {
      if (deps.isEyeTrackingReady()) {
        callback(true);
        return;
      }
      if (attempt >= EYE_ATTACH_MAX_ATTEMPTS) {
        callback(false);
        return;
      }
      setTimeout(() => waitForWakeEyeTrackingReady(callback, attempt + 1), EYE_ATTACH_RETRY_MS);
    }

    function reportSystemWakeStatus(status) {
      if (window.electronAPI && typeof window.electronAPI.reportSystemWakeStatus === "function") {
        window.electronAPI.reportSystemWakeStatus(status);
      }
    }

    function finishSystemWake(status) {
      rt.pendingSystemWakeId = null;
      lastSystemWakeId = status.id;
      lastSystemWakeStatus = status;
      reportSystemWakeStatus(status);
      if (queuedSystemWakePayload && !queuedSystemWakeReplayTimer) {
        queuedSystemWakeReplayTimer = setTimeout(() => {
          queuedSystemWakeReplayTimer = null;
          const payload = queuedSystemWakePayload;
          queuedSystemWakePayload = null;
          if (payload) recoverFromSystemWake(payload);
        }, 0);
      }
    }

    function recoverFromSystemWake(payload) {
      const id = payload && typeof payload.id === "string" ? payload.id : "";
      if (!id || id.length > 96) return;
      if (id === lastSystemWakeId && lastSystemWakeStatus) {
        reportSystemWakeStatus(lastSystemWakeStatus);
        return;
      }
      if (rt.pendingSystemWakeId || queuedSystemWakeReplayTimer) {
        if (id !== rt.pendingSystemWakeId) queuedSystemWakePayload = payload;
        return;
      }

      const rootBefore = deps.getCurrentSvgRoot();
      const lowPowerWasPaused = rt.lowPowerSvgPaused || deps.hasLowPowerPauseStyle(rootBefore);
      const eyeTargetWasCurrentDocument = deps.isEyeTrackingReady();

      // Do this even when the local mirror says false: the injected pause style or
      // the embedded SVG timeline can outlive that boolean across a system sleep.
      deps.resumeCurrentSvgForLowPower();
      // Re-run the whole policy (including the fresh 5s grace) instead of freezing
      // deep sleep on the first frame after wake.
      deps.scheduleLowPowerIdlePause();

      const needsEyes = deps.tracksEyesForFile(rt.currentState, rt.currentDisplayedSvg);
      const shouldReloadEyeObject =
        rt.lowPowerIdleMode &&
        needsEyes &&
        rt.clawdEl &&
        rt.clawdEl.tagName === "OBJECT" &&
        rt.currentDisplayedSvg;

      if (shouldReloadEyeObject) {
        const wakeContext = {
          id,
          wakeState: rt.currentState,
          wakeSvg: rt.currentDisplayedSvg,
          lowPowerWasPaused,
          pauseStyleRemoved: !deps.hasLowPowerPauseStyle(),
          eyeTargetWasCurrentDocument,
        };

        const finishWakeEyeObjectReload = (objectEl) => {
          waitForWakeEyeTrackingReady((eyeTrackingReady) => {
            if (rt.pendingSystemWakeId !== wakeContext.id) return;
            const stillCurrentWakeObject =
              rt.clawdEl === objectEl &&
              rt.currentDisplayedSvg === wakeContext.wakeSvg &&
              rt.currentState === wakeContext.wakeState;
            const ready = stillCurrentWakeObject && eyeTrackingReady;
            finishSystemWake({
              id: wakeContext.id,
              result: ready ? "resumed" : "error",
              lowPowerWasPaused: wakeContext.lowPowerWasPaused,
              pauseStyleRemoved: wakeContext.pauseStyleRemoved,
              eyeTrackingReady: ready,
              eyeTargetWasCurrentDocument: wakeContext.eyeTargetWasCurrentDocument,
              objectReloaded: stillCurrentWakeObject,
              eyeTargetRebound: ready,
            });
          });
        };

        const failWakeEyeObjectReload = () => {
          if (rt.pendingSystemWakeId !== wakeContext.id) return;
          if (rt.clawdEl && rt.clawdEl.tagName === "OBJECT" && rt.clawdEl.isConnected) {
            deps.attachEyeTracking(rt.clawdEl);
          }
          const eyeTrackingReady = deps.isEyeTrackingReady();
          finishSystemWake({
            id: wakeContext.id,
            result: "error",
            lowPowerWasPaused: wakeContext.lowPowerWasPaused,
            pauseStyleRemoved: wakeContext.pauseStyleRemoved,
            eyeTrackingReady,
            eyeTargetWasCurrentDocument: wakeContext.eyeTargetWasCurrentDocument,
            objectReloaded: false,
            eyeTargetRebound: !wakeContext.eyeTargetWasCurrentDocument && eyeTrackingReady,
          });
        };

        const reloadWakeObject = (reloadAttempt = 0) => {
          if (rt.pendingSystemWakeId !== wakeContext.id) return;
          if (
            rt.currentState !== wakeContext.wakeState ||
            rt.currentDisplayedSvg !== wakeContext.wakeSvg
          ) {
            failWakeEyeObjectReload();
            return;
          }
          deps.swapToFile(wakeContext.wakeSvg, wakeContext.wakeState, true, {
            allowImageFallback: false,
            forceDocumentReload: true,
            onReady: finishWakeEyeObjectReload,
            onError: (reason) => {
              if (rt.pendingSystemWakeId !== wakeContext.id) return;
              if (
                reason === "object-document-unavailable" &&
                reloadAttempt < WAKE_OBJECT_RELOAD_RETRIES
              ) {
                reloadWakeObject(reloadAttempt + 1);
                return;
              }
              failWakeEyeObjectReload();
            },
          });
        };

        rt.pendingSystemWakeId = id;
        deps.detachEyeTracking();
        reloadWakeObject();
        return;
      }

      if (
        needsEyes &&
        !deps.isEyeTrackingReady() &&
        rt.clawdEl &&
        rt.clawdEl.tagName === "OBJECT"
      ) {
        deps.detachEyeTracking();
        deps.attachEyeTracking(rt.clawdEl);
      }

      // This idempotent sync also covers wakes when the page was already unpaused
      // and the low-power resume path does not refresh layout.
      deps.syncJugglingFrontLayer();
      const status = {
        id,
        result: rootBefore ? "resumed" : "no-svg",
        lowPowerWasPaused,
        pauseStyleRemoved: !deps.hasLowPowerPauseStyle(),
        eyeTrackingReady: !needsEyes || deps.isEyeTrackingReady(),
        eyeTargetWasCurrentDocument,
        objectReloaded: false,
        eyeTargetRebound: needsEyes && !eyeTargetWasCurrentDocument && deps.isEyeTrackingReady(),
      };
      finishSystemWake(status);
    }

    function scheduleDisplayScaleReload() {
      if (displayScaleReloadTimer) clearTimeout(displayScaleReloadTimer);
      displayScaleReloadTimer = setTimeout(
        reloadSvgDocumentForDisplayScale,
        DISPLAY_SCALE_RELOAD_DEBOUNCE_MS
      );
    }

    function reloadSvgDocumentForDisplayScale() {
      displayScaleReloadTimer = null;
      // A swap in flight reads the scale when it commits. Look again afterwards, in
      // case it gets cancelled and leaves this document on screen.
      if (rt.pendingNext || rt.pendingSystemWakeId) {
        scheduleDisplayScaleReload();
        return;
      }
      const file = rt.currentDisplayedSvg;
      if (
        !rt._discreteSampling.has(file) ||
        !rt.clawdEl ||
        rt.clawdEl.tagName !== "OBJECT" ||
        !rt.clawdEl.isConnected
      )
        return;
      const scale = window.devicePixelRatio;
      try {
        const svgDoc = rt.clawdEl.contentDocument;
        if (
          !svgDoc ||
          displayScaleZoomByDocument.get(svgDoc) === (scale === 1 ? undefined : 1 / scale)
        )
          return;
      } catch {
        return;
      }
      // As after a system wake: a paused flag must not outlive the document it paused.
      deps.resumeCurrentSvgForLowPower();
      deps.scheduleLowPowerIdlePause();
      deps.detachEyeTracking();
      deps.swapToFile(file, rt.currentDisplayedState, true, {
        allowImageFallback: false,
        forceDocumentReload: true,
        onError: (reason) => {
          // Whatever replaced this reload brings its own eye tracking, but it may
          // have kept this document (a state returning to the displayed file).
          if (reason === "superseded") {
            scheduleDisplayScaleReload();
            return;
          }
          if (
            rt.clawdEl &&
            rt.clawdEl.tagName === "OBJECT" &&
            rt.clawdEl.isConnected &&
            deps.tracksEyesForFile(rt.currentDisplayedState, rt.currentDisplayedSvg)
          )
            deps.attachEyeTracking(rt.clawdEl);
        },
      });
    }

    function watchDisplayScale() {
      if (typeof window.matchMedia !== "function") return;
      // The query only describes the scale it was built for, so rebuild it each time.
      window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener(
        "change",
        () => {
          scheduleDisplayScaleReload();
          watchDisplayScale();
        },
        { once: true }
      );
    }

    if (window.electronAPI && typeof window.electronAPI.onSystemWake === "function") {
      window.electronAPI.onSystemWake(recoverFromSystemWake);
    }
    watchDisplayScale();

    // Multi-monitor seam clip applied to #pet-clip in screen space.
    function applyMiniClip(info) {
      if (!clipLayer) return;
      if (!info || !Number.isFinite(info.fraction)) {
        clipLayer.style.clipPath = "";
        return;
      }
      const f = Math.max(0, Math.min(1, info.fraction));
      if (info.edge === "left") {
        // Local display lies to the RIGHT of the seam — keep [f, 1], clip the left.
        clipLayer.style.clipPath = `inset(0 0 0 ${f * 100}%)`;
      } else {
        // Local display lies to the LEFT of the seam — keep [0, f], clip the right.
        clipLayer.style.clipPath = `inset(0 ${(1 - f) * 100}% 0 0)`;
      }
    }

    if (window.electronAPI && typeof window.electronAPI.onMiniClip === "function") {
      window.electronAPI.onMiniClip(applyMiniClip);
    }

    // Counter-flip asymmetric pixel-art glyphs (Zzz) inside SVG defs so they
    // render correctly when the container has scaleX(-1). Only the glyph shape

    return {
      applyMiniClip,
      normalizeVisualRequest,
      notifyVisualSettlement,
      settleSuccessfulVisual,
      isVisiblyOpaque,
      hasVisiblePetElement,
      forceVisiblePetElement,
      clearSwapVisibilityRescueTimer,
      getSwapVisibilityRescueDelay,
      scheduleSwapVisibilityRescue,
      getPendingSwapState,
      forceImageChannelReload,
      waitForWakeEyeTrackingReady,
      reportSystemWakeStatus,
      finishSystemWake,
      recoverFromSystemWake,
      scheduleDisplayScaleReload,
      reloadSvgDocumentForDisplayScale,
      watchDisplayScale,
    };
  }

  root.ClawdRendererRecovery = { create };
})(typeof globalThis !== "undefined" ? globalThis : window);
