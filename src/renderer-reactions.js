"use strict";

(function initRendererReactions(globalScope) {
  function create(deps = {}) {
    const { rt, facingStage, motionStage, particleLayer, CODEX_PET_VISUAL_BY_FILE } = deps;
    const directionalDragBridgeWarnings = new Set();
    const codexPetVisualBridgeWarnings = new Set();

    // ── Test-result reactions ──
    // Theme-independent decorative overlays. They never swap the current state
    // SVG, pause cursor tracking, or enter the click/drag reaction state machine.
    const TEST_CONFETTI_COLORS = ["#ff5d8f", "#ffd166", "#4ec3e0", "#8a5cff", "#5ad17a"];
    const testConfettiTimers = new Map();
    let testShakeTimer = null;

    function clearTestConfetti() {
      for (const [particle, timer] of testConfettiTimers) {
        if (timer) clearTimeout(timer);
        try {
          particle.remove();
        } catch {}
      }
      testConfettiTimers.clear();
    }

    function clearTestShake() {
      if (testShakeTimer) {
        clearTimeout(testShakeTimer);
        testShakeTimer = null;
      }
      if (facingStage) facingStage.classList.remove("clawd-test-shake");
    }

    function clearTestReactionVisuals() {
      clearTestConfetti();
      clearTestShake();
    }

    function burstTestConfetti() {
      clearTestReactionVisuals();
      if (!particleLayer) return;
      const count = 18;
      for (let i = 0; i < count; i++) {
        const particle = document.createElement("div");
        const startX = 30 + Math.floor((i / count) * 40);
        const dx = (i % 2 === 0 ? 1 : -1) * (10 + ((i * 7) % 60));
        const delay = (i % 6) * 40;
        particle.className = "clawd-test-confetti";
        particle.style.left = `${startX}%`;
        particle.style.background = TEST_CONFETTI_COLORS[i % TEST_CONFETTI_COLORS.length];
        particle.style.setProperty("--test-confetti-dx", `${dx}px`);
        particle.style.animationDelay = `${delay}ms`;
        particleLayer.appendChild(particle);
        const timer = setTimeout(() => {
          testConfettiTimers.delete(particle);
          try {
            particle.remove();
          } catch {}
        }, 1500 + delay);
        testConfettiTimers.set(particle, timer);
      }
    }

    function shakePetForTestFailure() {
      clearTestReactionVisuals();
      if (!facingStage) return;
      // Force a style flush so consecutive failed test runs restart the wobble.
      void facingStage.offsetWidth;
      facingStage.classList.add("clawd-test-shake");
      testShakeTimer = setTimeout(() => {
        testShakeTimer = null;
        try {
          facingStage.classList.remove("clawd-test-shake");
        } catch {}
      }, 650);
    }

    function playTestReaction(result) {
      if (rt.dndEnabled) return;
      if (result === "pass") burstTestConfetti();
      else if (result === "fail") shakePetForTestFailure();
    }

    if (window.electronAPI && typeof window.electronAPI.onPlayTestReaction === "function") {
      window.electronAPI.onPlayTestReaction(playTestReaction);
    }

    // Release an <object> SVG element: navigate away to unload the SVG document
    // (stops CSS animations and frees the internal frame), then remove from DOM.

    window.electronAPI.onDndChange((enabled) => {
      rt.dndEnabled = enabled;
      if (rt.dndEnabled) clearTestReactionVisuals();
    });

    // --- IPC-triggered reactions (from hit window via main relay) ---
    window.electronAPI.onStartDragReaction((requestOrDirection, legacyDirection) =>
      startDragReaction(requestOrDirection, legacyDirection)
    );
    window.electronAPI.onEndDragReaction(() => endDragReaction());

    // Gravity: squash on landing, scaled by the impact
    // intensity (0..1) and back to normal in 200-360 ms, and the spin while
    // thrown. Only #pet-motion-stage's `scale` and `rotate`: roam's bob animates
    // its `translate`, and the mini-left mirror lives on #pet-facing-stage.
    function isReducedMotionActive() {
      if (typeof rt.isReducedMotionActive === "function") return !!rt.isReducedMotionActive();
      return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    }

    let gravityLandAnimation = null;
    function playGravityLandSquash(intensity) {
      if (!(intensity > 0)) return;
      if (rt.dndEnabled || !motionStage || typeof motionStage.animate !== "function") return;
      if (isReducedMotionActive()) return;
      if (gravityLandAnimation) gravityLandAnimation.cancel();
      // Pivot on the feet line so the pet squashes onto the floor, not toward its middle.
      const feetFromBottom =
        rt._layout && rt._layout.baselineBottomRatio != null
          ? rt._layout.baselineBottomRatio
          : 0.05;
      motionStage.style.transformOrigin = `50% ${(1 - feetFromBottom) * 100}%`;
      const squash = (x, y, offset) => ({
        scale: `${1 + (x - 1) * intensity} ${1 + (y - 1) * intensity}`,
        ...(offset != null ? { offset } : {}),
      });
      const animation = motionStage.animate(
        [
          squash(1, 1),
          squash(1.35, 0.45, 0.1),
          squash(1.25, 0.6, 0.35),
          squash(1.08, 0.88, 0.65),
          squash(0.97, 1.04, 0.85),
          squash(1, 1),
        ],
        { duration: Math.round(200 + 160 * intensity) }
      );
      gravityLandAnimation = animation;
      const done = () => {
        if (gravityLandAnimation !== animation) return;
        gravityLandAnimation = null;
        // A new throw may already be spinning around its own pivot.
        if (!motionStage.style.rotate) motionStage.style.transformOrigin = "";
      };
      animation.onfinish = done;
      animation.oncancel = done;
    }
    if (typeof window.electronAPI.onGravityLanded === "function") {
      window.electronAPI.onGravityLanded((intensity) => playGravityLandSquash(intensity));
    }
    // A new drag ends the squash right away (its cancel event only comes later),
    // so it can't keep scaling the drag pose or the next throw's spin.
    function endGravityLandSquash() {
      const animation = gravityLandAnimation;
      if (!animation) return;
      gravityLandAnimation = null;
      animation.cancel();
      if (!motionStage.style.rotate) motionStage.style.transformOrigin = "";
    }
    if (typeof window.electronAPI.onGravitySquashEnd === "function") {
      window.electronAPI.onGravitySquashEnd(() => endGravityLandSquash());
    }

    // The spin pivots on the center of the theme's body box (layout.contentBox),
    // placed like applyNormalizedLayoutStyle does; it fits the window at any angle.
    function gravityBodyCenterOrigin() {
      const box = rt._layout && rt._layout.contentBox;
      if (!box) return "50% 50%";
      const unit = (rt._layout.visibleHeightRatio || 0.58) / box.height;
      const centerX = rt._layout.centerX != null ? rt._layout.centerX : box.x + box.width / 2;
      const baselineY = rt._layout.baselineY != null ? rt._layout.baselineY : box.y + box.height;
      const x =
        (rt._layout.centerXRatio != null ? rt._layout.centerXRatio : 0.5) +
        (box.x + box.width / 2 - centerX) * unit;
      const y =
        1 -
        (rt._layout.baselineBottomRatio != null ? rt._layout.baselineBottomRatio : 0.05) -
        (baselineY - (box.y + box.height / 2)) * unit;
      return `${x * 100}% calc(${y * 100}% - ${rt._viewportOffsetY || 0}px)`;
    }
    function applyGravityRotation(degrees) {
      if (!motionStage) return;
      const reduced = isReducedMotionActive();
      if (!degrees || reduced || rt.dndEnabled) {
        motionStage.style.rotate = "";
        if (!gravityLandAnimation) motionStage.style.transformOrigin = "";
        return;
      }
      motionStage.style.transformOrigin = gravityBodyCenterOrigin();
      motionStage.style.rotate = `${degrees}deg`;
    }
    if (typeof window.electronAPI.onGravityRotation === "function") {
      window.electronAPI.onGravityRotation((degrees) => applyGravityRotation(degrees));
    }
    window.electronAPI.onPlayClickReaction((svg, duration, options) =>
      playReaction(svg, duration, options)
    );
    // Settings cancels its own reaction preview when it closes; without this the
    // pet would hold the reaction visual, and its paused cursor polling, until the
    // clip's own timer fired. A reaction the user started by clicking the pet runs
    // on the same channel and must survive Settings closing, so only a preview is
    // cancelled here.
    window.electronAPI.onCancelClickReaction(() => {
      if (!rt.isSettingsPreviewReaction) return;
      if (rt.reactTimer) {
        clearTimeout(rt.reactTimer);
        rt.reactTimer = null;
      }
      endReaction();
    });

    function playReaction(requestOrFile, durationMs, options) {
      // A reaction preview now runs as long as the clip, so the next one can start
      // while this timer is still pending. Clearing it first keeps the old timer
      // from firing mid-clip and ending the new reaction early.
      if (rt.reactTimer) {
        clearTimeout(rt.reactTimer);
        rt.reactTimer = null;
      }
      const visualRequest = deps.normalizeVisualRequest(requestOrFile);
      const svgFile = visualRequest ? visualRequest.file : requestOrFile;
      rt.isSettingsPreviewReaction = !!(options && options.settingsPreview);
      rt.isReacting = true;
      deps.detachEyeTracking();
      deps.resumeCurrentSvgForLowPower();
      window.electronAPI.pauseCursorPolling();

      // Reactions do not attach eye tracking, but some themes force SVGs through
      // <object> so their SVG documents can load local sub-resources.
      deps.swapToFile(svgFile, null, undefined, { visualRequest });

      rt.reactTimer = setTimeout(() => endReaction(), durationMs);
    }

    function endReaction() {
      if (!rt.isReacting) return;
      rt.isReacting = false;
      rt.isSettingsPreviewReaction = false;
      rt.reactTimer = null;
      // A drag reaction holds the same cursor-polling pause and is still running;
      // endDragReaction() releases it when the drag itself ends.
      if (rt.isDragReacting) return;
      window.electronAPI.resumeFromReaction();
    }

    function cancelReaction() {
      if (rt.isReacting) {
        if (rt.reactTimer) {
          clearTimeout(rt.reactTimer);
          rt.reactTimer = null;
        }
        rt.isReacting = false;
        rt.isSettingsPreviewReaction = false;
      }
      if (rt.isDragReacting) {
        rt.isDragReacting = false;
      }
      rt.currentDragSvg = null;
      rt.currentDragDirection = null;
    }

    // --- Drag reaction (loops while dragging) ---
    function normalizeDragDirection(direction) {
      return direction === "left" || direction === "right" ? direction : null;
    }

    function usesDirectionalDragBridge(file) {
      return !!(file && rt._dragSvgs.left === file && rt._dragSvgs.right === file);
    }

    function warnDirectionalDragBridgeOnce(reason) {
      if (directionalDragBridgeWarnings.has(reason)) return;
      directionalDragBridgeWarnings.add(reason);
      console.warn(
        `Clawd: directional drag bridge unavailable (${reason}); keeping the fallback direction.`
      );
    }

    function applyDirectionalDragToObject(objectEl, direction, options = {}) {
      const normalized = normalizeDragDirection(direction);
      if (!normalized) return false;
      const warn = options.warn === true;
      if (!objectEl || objectEl.tagName !== "OBJECT") {
        if (warn) warnDirectionalDragBridgeOnce("non-object media channel");
        return false;
      }
      try {
        const root = objectEl.contentDocument && objectEl.contentDocument.documentElement;
        if (!root) {
          if (warn) warnDirectionalDragBridgeOnce("contentDocument unavailable");
          return false;
        }
        if (root.getAttribute("data-clawd-drag-directional") !== "v1") {
          if (warn) warnDirectionalDragBridgeOnce("v1 marker missing");
          return false;
        }
        if (root.getAttribute("data-clawd-drag-direction") !== normalized) {
          root.setAttribute("data-clawd-drag-direction", normalized);
        }
        return true;
      } catch {
        if (warn) warnDirectionalDragBridgeOnce("contentDocument access denied");
        return false;
      }
    }

    function getCodexPetVisualForFile(file) {
      if (!file) return null;
      const basename = String(file).replace(/\\/g, "/").split("/").pop().split(/[?#]/, 1)[0];
      return CODEX_PET_VISUAL_BY_FILE[basename] || null;
    }

    function getAssetDirectoryUrl(url) {
      const value = String(url || "").replace(/\\/g, "/");
      const slash = value.lastIndexOf("/");
      return slash >= 0 ? value.slice(0, slash) : "";
    }

    function restartCodexPetVisualAnimation(root) {
      if (!root || typeof root.getAnimations !== "function") return;
      let animations = [];
      try {
        animations = root.getAnimations({ subtree: true });
      } catch {
        return;
      }
      for (const animation of animations) {
        try {
          animation.currentTime = 0;
        } catch {}
      }
    }

    function warnCodexPetVisualBridgeOnce(reason) {
      if (codexPetVisualBridgeWarnings.has(reason)) return;
      codexPetVisualBridgeWarnings.add(reason);
      console.warn(
        `Clawd: Codex Pet visual bridge unavailable (${reason}); using a normal media swap.`
      );
    }

    function applyCodexPetVisualToObject(objectEl, file, options = {}) {
      const visual = getCodexPetVisualForFile(file);
      if (!visual) return false;
      const warn = options.warn === true;
      if (!objectEl || objectEl.tagName !== "OBJECT") {
        if (warn) warnCodexPetVisualBridgeOnce("non-object media channel");
        return false;
      }
      try {
        const root = objectEl.contentDocument && objectEl.contentDocument.documentElement;
        if (!root) {
          if (warn) warnCodexPetVisualBridgeOnce("contentDocument unavailable");
          return false;
        }
        if (root.getAttribute("data-clawd-codex-pet-visuals") !== "v1") {
          if (warn) warnCodexPetVisualBridgeOnce("v1 marker missing");
          return false;
        }
        const unchanged = root.getAttribute("data-clawd-codex-pet-visual") === visual;
        if (!unchanged) root.setAttribute("data-clawd-codex-pet-visual", visual);
        if (visual === "drag-directional") {
          const direction = normalizeDragDirection(options.direction);
          if (direction && root.getAttribute("data-clawd-drag-direction") !== direction) {
            root.setAttribute("data-clawd-drag-direction", direction);
          }
        }
        if (unchanged && options.restart === true) restartCodexPetVisualAnimation(root);
        return true;
      } catch {
        if (warn) warnCodexPetVisualBridgeOnce("contentDocument access denied");
        return false;
      }
    }

    function startDragReaction(requestOrDirection, legacyDirection) {
      const visualRequest = deps.normalizeVisualRequest(requestOrDirection);
      const direction = legacyDirection !== undefined ? legacyDirection : requestOrDirection;
      if (rt.dndEnabled) {
        deps.notifyVisualSettlement(visualRequest, "failed", {
          actualFile: rt.currentDisplayedSvg || null,
          channel: rt.clawdEl && rt.clawdEl.tagName === "OBJECT" ? "object" : "img",
          verified: false,
        });
        return;
      }
      const normalizedDirection = normalizeDragDirection(direction);
      const dragSvg = visualRequest
        ? visualRequest.file
        : (normalizedDirection && rt._dragSvgs[normalizedDirection]) || rt._dragSvg;
      if (!dragSvg) return;
      rt.currentDragDirection = normalizedDirection;
      if (rt.isDragReacting && rt.currentDragSvg === dragSvg) {
        if (usesDirectionalDragBridge(dragSvg) && rt.currentDisplayedSvg === dragSvg) {
          applyDirectionalDragToObject(rt.clawdEl, rt.currentDragDirection, { warn: true });
        }
        if (usesDirectionalDragBridge(dragSvg) && rt.pendingNext && rt.pendingSvgFile === dragSvg) {
          applyDirectionalDragToObject(rt.pendingNext, rt.currentDragDirection);
        }
        if (!visualRequest) return;
        if (rt.pendingNext && rt.pendingSvgFile === dragSvg) {
          rt.pendingNext.__clawdVisualRequest = visualRequest;
          return;
        }
        if (rt.clawdEl && rt.clawdEl.isConnected && rt.currentDisplayedSvg === dragSvg) {
          deps.notifyVisualSettlement(visualRequest, "already-displayed", {
            actualFile: dragSvg,
            channel: rt.clawdEl.tagName === "OBJECT" ? "object" : "img",
            verified: true,
          });
          return;
        }
      }

      if (!rt.isDragReacting && rt.isReacting) {
        if (rt.reactTimer) {
          clearTimeout(rt.reactTimer);
          rt.reactTimer = null;
        }
        rt.isReacting = false;
        rt.isSettingsPreviewReaction = false;
      }

      rt.isDragReacting = true;
      rt.currentDragSvg = dragSvg;
      deps.detachEyeTracking();
      deps.resumeCurrentSvgForLowPower();
      window.electronAPI.pauseCursorPolling();
      deps.swapToFile(dragSvg, null, undefined, { visualRequest });
    }

    function endDragReaction() {
      const wasDragReacting = rt.isDragReacting;
      rt.isDragReacting = false;
      rt.currentDragSvg = null;
      rt.currentDragDirection = null;
      // A click reaction that started during the drag holds the same cursor-polling
      // pause and is still running; endReaction() releases it when that one ends.
      if (!wasDragReacting || rt.isReacting) return;
      window.electronAPI.resumeFromReaction();
    }

    const PET_TINT_FILTER_TOKEN_RE =
      /^(?:hue-rotate\(-?\d+(?:\.\d+)?deg\)|(?:saturate|brightness|contrast|sepia|grayscale)\(\d+(?:\.\d+)?\))$/;

    function isSafePetTintFilter(value) {
      if (value === "") return true;
      if (typeof value !== "string" || value.length > 240) return false;
      const tokens = value.trim().split(/\s+/);
      return tokens.length > 0 && tokens.every((token) => PET_TINT_FILTER_TOKEN_RE.test(token));
    }

    function normalizePetTintPayload(payload) {
      if (!payload || typeof payload !== "object") return { id: "none", filter: "" };
      const id = typeof payload.id === "string" ? payload.id : "";
      const filter = typeof payload.filter === "string" ? payload.filter.trim() : "";
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) return { id: "none", filter: "" };
      if (!isSafePetTintFilter(filter)) return { id: "none", filter: "" };
      if (id === "none") return filter === "" ? { id, filter } : { id: "none", filter: "" };
      if (!filter) return { id: "none", filter: "" };
      return { id, filter };
    }

    function applyPetTintToElement(element) {
      if (!element) return;
      const isPetObject =
        element.tagName === "OBJECT" &&
        element.classList &&
        element.classList.contains("clawd-object");
      const isPetImg =
        element.tagName === "IMG" && element.classList && element.classList.contains("clawd-img");
      if (!isPetObject && !isPetImg) return;
      element.style.filter = rt._petTintSupported ? rt._petTintPayload.filter : "";
    }

    function applyPetTintToAllMedia() {
      for (const element of getPetMediaElements()) applyPetTintToElement(element);
      deps.applyPetTintToJugglingFront();
    }

    function setPetTintPayload(payload) {
      rt._petTintPayload = normalizePetTintPayload(payload);
      applyPetTintToAllMedia();
    }

    if (window.electronAPI && typeof window.electronAPI.onPetTintChange === "function") {
      window.electronAPI.onPetTintChange(setPetTintPayload);
    }

    // Kimi CLI permission hold: re-trigger the current animation so it loops
    // while the user is reviewing the permission prompt.
    window.electronAPI.onKimiPermissionPulse(() => {
      if (rt.pendingNext) return;
      if (rt.clawdEl && rt.clawdEl.isConnected && rt.currentDisplayedSvg) {
        deps.swapToFile(rt.currentDisplayedSvg, rt.currentState);
      }
    });

    return {
      clearTestConfetti,
      clearTestShake,
      clearTestReactionVisuals,
      burstTestConfetti,
      shakePetForTestFailure,
      playTestReaction,
      playGravityLandSquash,
      endGravityLandSquash,
      gravityBodyCenterOrigin,
      applyGravityRotation,
      playReaction,
      endReaction,
      cancelReaction,
      normalizeDragDirection,
      usesDirectionalDragBridge,
      warnDirectionalDragBridgeOnce,
      applyDirectionalDragToObject,
      getCodexPetVisualForFile,
      getAssetDirectoryUrl,
      restartCodexPetVisualAnimation,
      warnCodexPetVisualBridgeOnce,
      applyCodexPetVisualToObject,
      startDragReaction,
      endDragReaction,
      isSafePetTintFilter,
      normalizePetTintPayload,
      applyPetTintToElement,
      applyPetTintToAllMedia,
      setPetTintPayload,
    };
  }

  globalScope.ClawdRendererReactions = { create };
})(typeof globalThis !== "undefined" ? globalThis : window);
