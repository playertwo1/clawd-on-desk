"use strict";

(function initRendererEyeTracking(root) {
  const EYE_ATTACH_RETRY_MS = 16;
  const EYE_ATTACH_MAX_ATTEMPTS = 60;
  const CLOUDLING_POINTER_BRIDGE_STATES = new Set(["idle", "mini-idle", "mini-peek"]);
  const ACCESSORY_SLOT_NAMES = Object.freeze(["head", "mouth"]);

  function create(deps = {}) {
    const { rt, shouldSuppressPassiveTrackingForLowPower } = deps;
    let eyeAttachToken = 0;
    let _layerAnimFrame = null;

    const LAYER_SETTLE_EPSILON = 0.02;

    deps.initWithConfig(rt.tc);

    // Theme switch: reload + IPC push overrides additionalArguments
    window.electronAPI.onThemeConfig((newConfig) => {
      // Clean up layered tracking before reinitializing
      _cleanupLayeredTracking();
      cancelPendingSwap("theme-config");
      clearAllAccessoryRuntimes({ clearAsset: true });
      deps.initWithConfig(newConfig);
      applyPetTintToAllMedia();
    });

    window.electronAPI.onViewportOffset((offsetY) => {
      deps.setViewportOffset(offsetY);
    });

    window.electronAPI.onViewportOffsetX((offsetX) => {
      deps.setViewportOffsetX(offsetX);
    });

    function applyGlyphFlipCompensation(objectEl) {
      if (!objectEl || objectEl.tagName !== "OBJECT") return;
      try {
        const doc = objectEl.contentDocument;
        if (!doc) return;
        const svgWindow = objectEl.contentWindow;
        if (svgWindow && typeof svgWindow.__clawdSetGlyphFlipCompensation === "function") {
          svgWindow.__clawdSetGlyphFlipCompensation(true);
        }
        for (const [id, w] of Object.entries(rt._glyphFlipDefs)) {
          const el = doc.getElementById(id);
          if (el) el.setAttribute("transform", `translate(${w}, 0) scale(-1, 1)`);
        }
      } catch {}
    }

    function removeGlyphFlipCompensation(objectEl) {
      if (!objectEl || objectEl.tagName !== "OBJECT") return;
      try {
        const doc = objectEl.contentDocument;
        if (!doc) return;
        const svgWindow = objectEl.contentWindow;
        if (svgWindow && typeof svgWindow.__clawdSetGlyphFlipCompensation === "function") {
          svgWindow.__clawdSetGlyphFlipCompensation(false);
        }
        for (const id of Object.keys(rt._glyphFlipDefs)) {
          const el = doc.getElementById(id);
          if (el) el.removeAttribute("transform");
        }
      } catch {}
    }

    function needsEyeTracking(state) {
      return rt._eyeTrackingStates.includes(state);
    }

    /**
     * Determine if this state+file combination should attach eye tracking.
     * Idle can rest on a non-follow visual (#509); only the follow sprite carries
     * eye targets, and tick.js only streams eye movement for that exact file —
     * attaching to anything else retries until timeout, or freezes stale offsets
     * into a third-party SVG that happens to expose targets.
     */
    function tracksEyesForFile(state, file) {
      if (!needsEyeTracking(state)) return false;
      return state !== "idle" || file === rt._idleFollowSvg;
    }

    /**
     * Determine if a state+file needs the <object> channel.
     */

    function shouldUseCloudlingPointerBridge(state, file) {
      return CLOUDLING_POINTER_BRIDGE_STATES.has(state) && deps.isSvgFile(file);
    }

    function normalizeCloudlingPointerPayload(payload) {
      if (!payload || !Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return null;
      return {
        x: payload.x,
        y: payload.y,
        inside: !!payload.inside,
      };
    }

    function getDisplayedCloudlingPointerPayload(payload) {
      const next = { ...payload };
      if (rt.miniLeftFlip) {
        const viewBox = deps.resolveViewBox(rt.currentState, rt.currentDisplayedSvg);
        if (viewBox && Number.isFinite(viewBox.x) && Number.isFinite(viewBox.width)) {
          next.x = viewBox.x + viewBox.width - (payload.x - viewBox.x);
        }
      }
      return next;
    }

    function callCloudlingPointerBridge(objectEl, payload) {
      if (!objectEl || objectEl.tagName !== "OBJECT" || !payload) return false;
      try {
        const svgWindow = objectEl.contentWindow;
        if (svgWindow && typeof svgWindow.__cloudlingSetPointer === "function") {
          svgWindow.__cloudlingSetPointer(payload);
          return true;
        }
      } catch {}
      return false;
    }

    // biome-ignore format: exact source-text assertion in test/renderer-low-power.test.js
    function applyCloudlingPointerBridge(payload) {
      const normalized = normalizeCloudlingPointerPayload(payload);
      if (!normalized) return;
      rt.lastCloudlingPointerPayload = normalized;
  if (shouldSuppressPassiveTrackingForLowPower()) return;
  if (!shouldUseCloudlingPointerBridge(rt.currentState, rt.currentDisplayedSvg)) return;
      callCloudlingPointerBridge(rt.clawdEl, getDisplayedCloudlingPointerPayload(normalized));
    }

    function clearCloudlingPointerBridge(objectEl = rt.clawdEl) {
      const payload = {
        ...(rt.lastCloudlingPointerPayload || { x: 0, y: 0 }),
        inside: false,
      };
      callCloudlingPointerBridge(objectEl, getDisplayedCloudlingPointerPayload(payload));
    }

    /**
     * Get the full asset URL for a file.
     * SVGs use _assetsPath (which may point to cache for external themes).
     * Non-SVGs use _sourceAssetsPath if available (direct from theme dir).
     */

    // ── Single-target eye tracking (legacy) ──

    function applyEyeMove(dx, dy) {
      if (rt.eyeTarget) {
        rt.eyeTarget.setAttribute("transform", `translate(${dx}, ${dy})`);
      }
      if (rt.bodyTarget || rt.shadowTarget) {
        const bdx = Math.round(dx * rt._bodyScale * 2) / 2;
        const bdy = Math.round(dy * rt._bodyScale * 2) / 2;
        if (rt.bodyTarget) rt.bodyTarget.setAttribute("transform", `translate(${bdx}, ${bdy})`);
        if (rt.shadowTarget) {
          const absDx = Math.abs(bdx);
          const scaleX = 1 + absDx * rt._shadowStretch;
          const shiftX = Math.round(bdx * rt._shadowShift * 2) / 2;
          rt.shadowTarget.setAttribute("transform", `translate(${shiftX}, 0) scale(${scaleX}, 1)`);
        }
      }
      for (const slotName of ACCESSORY_SLOT_NAMES) {
        const slot = deps.getAccessorySlot(slotName);
        if (slot.followTimer == null) continue;
        clearTimeout(slot.followTimer);
        slot.followTimer = null;
        const key = slot.followKey;
        slot.raf = requestAnimationFrame(() => deps.accessoryFollowTick(slotName, key));
      }
    }

    // ── Layered tracking helpers ──

    /**
     * Wrap a single SVG element in a <g> for transform control.
     * Returns the wrapper <g>, or null if element not found.
     */
    function _wrapSvgElement(svgDoc, el) {
      if (!el) return null;
      const wrapper = svgDoc.createElementNS("http://www.w3.org/2000/svg", "g");
      wrapper.setAttribute("data-tracking-wrapper", "1");
      el.parentNode.insertBefore(wrapper, el);
      wrapper.appendChild(el);
      return wrapper;
    }

    /**
     * Unwrap all tracking wrappers in the SVG document (restore original structure).
     */
    function _unwrapAll(svgDoc) {
      if (!svgDoc) return;
      try {
        const wrappers = svgDoc.querySelectorAll("[data-tracking-wrapper]");
        for (const wrapper of wrappers) {
          const parent = wrapper.parentNode;
          if (!parent) continue;
          // Move all children out of wrapper, then remove wrapper
          while (wrapper.firstChild) {
            parent.insertBefore(wrapper.firstChild, wrapper);
          }
          parent.removeChild(wrapper);
        }
      } catch {}
    }

    function _getLayerTarget(layer, rawDx, rawDy) {
      const scale = layer.maxOffset / (rt._themeMaxOffset || 20);
      return [rawDx * scale, rawDy * scale];
    }

    function _layerNeedsAnimation(layer, rawDx, rawDy) {
      const [tx, ty] = _getLayerTarget(layer, rawDx, rawDy);
      return (
        Math.abs(layer.x - tx) >= LAYER_SETTLE_EPSILON ||
        Math.abs(layer.y - ty) >= LAYER_SETTLE_EPSILON
      );
    }

    /**
     * Initialize layered tracking for a loaded SVG document.
     * Creates <g> wrappers for each element listed in trackingLayers config.
     */
    function _initLayeredTracking(svgDoc) {
      if (!rt._trackingLayersConfig || !svgDoc) return;

      rt._trackingLayers = {};

      for (const [layerName, layerCfg] of Object.entries(rt._trackingLayersConfig)) {
        const wrappers = [];

        // Wrap elements by ID
        if (layerCfg.ids) {
          for (const id of layerCfg.ids) {
            const el = svgDoc.getElementById(id);
            const w = _wrapSvgElement(svgDoc, el);
            if (w) wrappers.push(w);
          }
        }

        // Wrap elements by class
        if (layerCfg.classes) {
          for (const cls of layerCfg.classes) {
            const els = svgDoc.querySelectorAll(`.${cls}`);
            for (const el of els) {
              const w = _wrapSvgElement(svgDoc, el);
              if (w) wrappers.push(w);
            }
          }
        }

        rt._trackingLayers[layerName] = {
          wrappers,
          maxOffset: layerCfg.maxOffset || 10,
          ease: layerCfg.ease || 0.15,
          x: 0,
          y: 0,
        };
      }

      rt._layerTargetDx = rt.lastEyeDx;
      rt._layerTargetDy = rt.lastEyeDy;
      if (
        Object.values(rt._trackingLayers).some((layer) =>
          _layerNeedsAnimation(layer, rt._layerTargetDx, rt._layerTargetDy)
        )
      ) {
        _startLayerAnimLoop();
      }
    }

    /**
     * Start the requestAnimationFrame easing loop for layered tracking.
     */
    function _startLayerAnimLoop() {
      if (_layerAnimFrame) return; // already running

      function tick() {
        if (!rt._trackingLayers) {
          _layerAnimFrame = null;
          return;
        }
        // biome-ignore format: exact source-text assertion in test/renderer-low-power.test.js
        if (shouldSuppressPassiveTrackingForLowPower()) { _layerAnimFrame = null; return; }

        const rawDx = rt._layerTargetDx;
        const rawDy = rt._layerTargetDy;
        let allSettled = true;

        for (const layer of Object.values(rt._trackingLayers)) {
          // Scale the pre-calculated offset (from tick.js, already in [-maxOffset, maxOffset])
          // to this layer's range. No second normalization — tick.js already did it.
          const [tx, ty] = _getLayerTarget(layer, rawDx, rawDy);

          // Lerp towards target
          layer.x += (tx - layer.x) * layer.ease;
          layer.y += (ty - layer.y) * layer.ease;

          if (Math.abs(layer.x - tx) < LAYER_SETTLE_EPSILON) layer.x = tx;
          if (Math.abs(layer.y - ty) < LAYER_SETTLE_EPSILON) layer.y = ty;

          // Snap to zero when very close (avoid sub-pixel jitter)
          if (Math.abs(layer.x) < 0.01 && Math.abs(layer.y) < 0.01 && tx === 0 && ty === 0) {
            layer.x = 0;
            layer.y = 0;
          }

          if (layer.x !== tx || layer.y !== ty) allSettled = false;

          // Quantize to quarter-pixel grid for smooth rendering
          const qx = Math.round(layer.x * 4) / 4;
          const qy = Math.round(layer.y * 4) / 4;

          // Apply transform to all wrappers in this layer
          for (const w of layer.wrappers) {
            w.setAttribute("transform", `translate(${qx},${qy})`);
          }
        }

        if (allSettled) {
          _layerAnimFrame = null;
          return;
        }

        _layerAnimFrame = requestAnimationFrame(tick);
      }

      _layerAnimFrame = requestAnimationFrame(tick);
    }

    function _cancelLayerAnimLoop() {
      if (_layerAnimFrame) {
        cancelAnimationFrame(_layerAnimFrame);
        _layerAnimFrame = null;
      }
    }

    /**
     * Clean up layered tracking: cancel RAF, unwrap elements, reset state.
     */
    function _cleanupLayeredTracking() {
      _cancelLayerAnimLoop();

      // Unwrap elements in the current SVG if still accessible
      if (rt._trackingLayers && rt.clawdEl && rt.clawdEl.tagName === "OBJECT") {
        try {
          _unwrapAll(rt.clawdEl.contentDocument);
        } catch {}
      }

      rt._trackingLayers = null;
      rt._layerTargetDx = 0;
      rt._layerTargetDy = 0;
      rt._layeredTrackingObj = null;
      rt._layeredTrackingDocument = null;
    }

    // ── Attach / Detach (dispatches to correct system) ──

    function attachEyeTracking(objectEl) {
      if (!objectEl || objectEl.tagName !== "OBJECT") return;
      const token = ++eyeAttachToken;
      rt.eyeTarget = null;
      rt.bodyTarget = null;
      rt.shadowTarget = null;

      const tryAttach = (attempt) => {
        if (token !== eyeAttachToken) return;
        if (!objectEl || !objectEl.isConnected) return;

        try {
          const svgDoc = objectEl.contentDocument;
          if (!svgDoc) {
            if (attempt < EYE_ATTACH_MAX_ATTEMPTS)
              setTimeout(() => tryAttach(attempt + 1), EYE_ATTACH_RETRY_MS);
            return;
          }

          // Layered tracking: wrap elements and start RAF loop
          if (rt._useLayeredTracking) {
            // Skip if already tracking this exact <object> element
            if (rt._trackingLayers && rt._layeredTrackingObj === objectEl) return;
            _initLayeredTracking(svgDoc);
            rt._layeredTrackingObj = objectEl;
            rt._layeredTrackingDocument = svgDoc;
            return;
          }

          // Single-target tracking (legacy)
          const eyes = svgDoc && svgDoc.getElementById(rt._eyeIds.eyes);
          if (eyes) {
            rt.eyeTarget = eyes;
            rt.bodyTarget = svgDoc.getElementById(rt._eyeIds.body);
            rt.shadowTarget = svgDoc.getElementById(rt._eyeIds.shadow);
            applyEyeMove(rt.lastEyeDx, rt.lastEyeDy);
            return;
          }
        } catch (e) {
          console.warn("Cannot access SVG contentDocument for eye tracking:", e.message);
          return;
        }

        if (attempt >= EYE_ATTACH_MAX_ATTEMPTS) {
          console.warn("Timed out waiting for SVG eye targets");
          return;
        }
        setTimeout(() => tryAttach(attempt + 1), EYE_ATTACH_RETRY_MS);
      };

      tryAttach(0);
    }

    function detachEyeTracking() {
      eyeAttachToken++;
      // Single-target cleanup
      rt.eyeTarget = null;
      rt.bodyTarget = null;
      rt.shadowTarget = null;
      // Layered tracking cleanup
      _cleanupLayeredTracking();
    }

    function isEyeTrackingReady() {
      if (!rt.clawdEl || rt.clawdEl.tagName !== "OBJECT" || !rt.clawdEl.isConnected) return false;
      let currentDocument = null;
      try {
        currentDocument = rt.clawdEl.contentDocument;
      } catch {
        return false;
      }
      if (!currentDocument) return false;
      if (rt._trackingLayers && rt._layeredTrackingObj === rt.clawdEl) {
        return rt._layeredTrackingDocument === currentDocument;
      }
      return !!(
        rt.eyeTarget &&
        rt.eyeTarget.ownerDocument === currentDocument &&
        rt.eyeTarget.ownerDocument.defaultView
      );
    }

    window.electronAPI.onEyeMove((dx, dy) => {
      const effectiveDx = rt.miniLeftFlip ? -dx : dx;
      rt.lastEyeDx = effectiveDx;
      rt.lastEyeDy = dy;

      deps.noteLowPowerActivity();

      // biome-ignore format: exact source-text assertion in test/renderer-low-power.test.js
      if (shouldSuppressPassiveTrackingForLowPower()) {
    _cancelLayerAnimLoop();
    return;
  }

      if ((rt.eyeTarget || rt._trackingLayers) && !isEyeTrackingReady()) {
        detachEyeTracking();
        if (
          rt.clawdEl &&
          rt.clawdEl.isConnected &&
          rt.clawdEl.tagName === "OBJECT" &&
          tracksEyesForFile(rt.currentState, rt.currentDisplayedSvg)
        )
          attachEyeTracking(rt.clawdEl);
        return;
      }

      if (rt._trackingLayers) {
        // Layered tracking: store targets, RAF loop handles easing
        rt._layerTargetDx = effectiveDx;
        rt._layerTargetDy = dy;
        _startLayerAnimLoop();
        return;
      }

      // Single-target tracking (legacy)
      applyEyeMove(effectiveDx, dy);
    });

    if (window.electronAPI && typeof window.electronAPI.onCloudlingPointer === "function") {
      window.electronAPI.onCloudlingPointer((payload) => {
        applyCloudlingPointerBridge(payload);
      });
    }

    // --- Wake from doze (smooth eye opening) ---
    window.electronAPI.onWakeFromDoze(() => {
      if (rt.clawdEl && rt.clawdEl.tagName === "OBJECT" && rt.clawdEl.contentDocument) {
        try {
          const eyes = rt.clawdEl.contentDocument.getElementById(
            rt._eyeIds.dozeEyes || "eyes-doze"
          );
          if (eyes) eyes.style.transform = "scaleY(1)";
        } catch {}
      }
    });

    return {
      applyGlyphFlipCompensation,
      removeGlyphFlipCompensation,
      needsEyeTracking,
      tracksEyesForFile,
      shouldUseCloudlingPointerBridge,
      normalizeCloudlingPointerPayload,
      getDisplayedCloudlingPointerPayload,
      callCloudlingPointerBridge,
      applyCloudlingPointerBridge,
      clearCloudlingPointerBridge,
      applyEyeMove,
      _startLayerAnimLoop,
      _cancelLayerAnimLoop,
      _cleanupLayeredTracking,
      attachEyeTracking,
      detachEyeTracking,
      isEyeTrackingReady,
    };
  }

  root.ClawdRendererEyeTracking = { create };
})(typeof globalThis !== "undefined" ? globalThis : window);
