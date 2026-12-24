"use strict";

(function initRendererAccessories(root) {
  const ACCESSORY_SLOT_NAMES = Object.freeze(["head", "mouth"]);

  function createAccessorySlotRuntime(element) {
    return {
      element,
      supported: false,
      attachments: null,
      payload: { id: "none", assetFile: null, aspect: 1, widthScale: 1, offsetY: 0 },
      assetFile: null,
      assetReady: false,
      assetSettled: true,
      assetLoadTimer: null,
      assetWaiters: [],
      raf: null,
      followTimer: null,
      smilTimer: null,
      lastLayout: null,
      followKey: null,
      pausedRoot: null,
      documentPaused: false,
      diagnostics: new Set(),
    };
  }

  function create(deps = {}) {
    const {
      rt,
      assetDirectionStage,
      accessoryEl,
      mouthAccessoryEl,
      accessoryLayout,
      accessoryDescriptor,
      ACCESSORY_SETTLE_TIMEOUT_MS,
      discreteSamplingFollowByDocument,
      displayScaleZoomByDocument,
    } = deps;
    const _accessorySlots = {
      head: createAccessorySlotRuntime(accessoryEl),
      mouth: createAccessorySlotRuntime(mouthAccessoryEl),
    };

    // ── Pet accessory wardrobe ──
    // Accessories are a persistent sibling of pet media. They never enter an SVG
    // document and never share the media filter or swap cleanup selector.
    function normalizeAccessoryPayload(payload) {
      const none = {
        id: "none",
        assetFile: null,
        aspect: 1,
        widthScale: 1,
        offsetY: 0,
      };
      if (!payload || typeof payload !== "object") return none;
      const id = typeof payload.id === "string" ? payload.id : "";
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) return none;
      if (id === "none") return none;
      const assetFile = typeof payload.assetFile === "string" ? payload.assetFile : "";
      if (!/^[a-z][a-z0-9-]{0,63}\.svg$/.test(assetFile)) return none;
      if (assetFile.includes("/") || assetFile.includes("\\")) return none;
      const aspect = payload.aspect;
      const widthScale = payload.widthScale;
      const offsetY = payload.offsetY;
      if (!Number.isFinite(aspect) || aspect < 0.1 || aspect > 10) return none;
      if (!Number.isFinite(widthScale) || widthScale < 0.25 || widthScale > 2.5) return none;
      if (!Number.isFinite(offsetY) || Math.abs(offsetY) > 64) return none;
      return { id, assetFile, aspect, widthScale, offsetY };
    }

    function getAccessorySlot(slotName) {
      return _accessorySlots[slotName] || null;
    }

    function cancelAccessoryFollow(slotName) {
      const slot = getAccessorySlot(slotName);
      if (!slot) return;
      if (slot.raf != null) {
        cancelAnimationFrame(slot.raf);
        slot.raf = null;
      }
      if (slot.followTimer != null) {
        clearTimeout(slot.followTimer);
        slot.followTimer = null;
      }
      slot.followKey = null;
    }

    function hideAccessory(slotName, { syncFront = true } = {}) {
      const slot = getAccessorySlot(slotName);
      if (!slot) return;
      cancelAccessoryFollow(slotName);
      slot.lastLayout = null;
      if (!slot.element) return;
      slot.element.style.visibility = "hidden";
      // A document-backed accessory that is still loading must stay mounted;
      // otherwise a fast state change to a hidden pose can abort its first load
      // and leave the slot unable to recover when a visible pose returns.
      slot.element.style.display =
        slot.element.tagName === "OBJECT" && !slot.assetSettled ? "block" : "none";
      slot.element.style.transform = "";
      // Hidden document-backed accessories must not keep advancing their SMIL
      // timeline behind a sprite that declares the slot hidden.
      deps.setAccessorySvgLowPowerPaused(slotName, true);
      // A layout refresh already syncs after visiting its requested slots.
      if (slotName === "head" && syncFront) syncJugglingFrontLayer();
    }

    function clearAccessoryAssetLoadTimer(slotName) {
      const slot = getAccessorySlot(slotName);
      if (!slot || slot.assetLoadTimer == null) return;
      clearTimeout(slot.assetLoadTimer);
      slot.assetLoadTimer = null;
    }

    function flushAccessoryAssetWaiters(slotName) {
      const slot = getAccessorySlot(slotName);
      if (!slot) return;
      const waiters = slot.assetWaiters;
      slot.assetWaiters = [];
      for (const waiter of waiters) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.callback();
      }
    }

    function clearAccessoryRuntime(slotName, options = {}) {
      const slot = getAccessorySlot(slotName);
      if (!slot) return;
      hideAccessory(slotName);
      slot.diagnostics.clear();
      if (!options.clearAsset) return;
      clearAccessoryAssetLoadTimer(slotName);
      if (slot.element) {
        // Clearing data on a hidden object can retain its document, so leave it paused.
        slot.element.onload = null;
        slot.element.onerror = null;
        try {
          if (slot.element.tagName === "OBJECT") slot.element.data = "";
          else slot.element.src = "";
        } catch {}
      }
      slot.pausedRoot = null;
      slot.documentPaused = false;
      slot.assetFile = null;
      slot.assetReady = false;
      slot.assetSettled = true;
      flushAccessoryAssetWaiters(slotName);
    }

    function clearAllAccessoryRuntimes(options = {}) {
      for (const slotName of ACCESSORY_SLOT_NAMES) clearAccessoryRuntime(slotName, options);
    }

    function noteAccessoryDiagnostic(slotName, file, reason) {
      const slot = getAccessorySlot(slotName);
      if (!slot) return;
      const key = `${file || "unknown"}|${reason}`;
      if (slot.diagnostics.has(key)) return;
      slot.diagnostics.add(key);
      try {
        console.warn(`Clawd: ${slotName} accessory fallback for ${file || "unknown"}: ${reason}`);
      } catch {}
    }

    function getAccessoryDescriptor(slotName, file, state) {
      const slot = getAccessorySlot(slotName);
      if (!slot || !slot.supported || !slot.attachments || !file) return null;
      if (
        !accessoryDescriptor ||
        typeof accessoryDescriptor.resolveAccessoryDescriptor !== "function"
      )
        return null;
      return accessoryDescriptor.resolveAccessoryDescriptor({
        attachments: slot.attachments,
        slot: slotName,
        itemId: slot.payload.id,
        file: String(file).replace(/^.*[\/\\]/, ""),
        state,
      });
    }

    function getAccessoryStageSize() {
      const width =
        assetDirectionStage && (assetDirectionStage.clientWidth || assetDirectionStage.offsetWidth);
      const height =
        assetDirectionStage &&
        (assetDirectionStage.clientHeight || assetDirectionStage.offsetHeight);
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
        return null;
      return { width, height };
    }

    function getMediaLayoutBox(media) {
      if (!media) return null;
      const x = media.offsetLeft;
      const y = media.offsetTop;
      const width = media.clientWidth || media.offsetWidth;
      const height = media.clientHeight || media.offsetHeight;
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
      return { x, y, width, height };
    }

    function ensureAccessoryAsset(slotName) {
      const slot = getAccessorySlot(slotName);
      if (!slot || !slot.element || !slot.payload.assetFile) return false;
      const file = slot.payload.assetFile;
      if (slot.assetFile === file) return slot.assetReady;

      slot.assetFile = file;
      slot.assetReady = false;
      slot.assetSettled = false;
      // Chromium does not create an <object>'s nested SVG document while the
      // element is display:none. Keep document-backed accessories mounted but
      // visually hidden until their load event and first layout complete.
      slot.element.style.visibility = "hidden";
      slot.element.style.display = slot.element.tagName === "OBJECT" ? "block" : "none";
      slot.element.onload = () => {
        if (slot.assetFile !== file) return;
        clearAccessoryAssetLoadTimer(slotName);
        slot.assetReady = true;
        slot.assetSettled = true;
        if (rt.lowPowerSvgPaused || rt.petHidden)
          deps.setAccessorySvgLowPowerPaused(slotName, true);
        refreshAccessoryLayout(slotName);
        flushAccessoryAssetWaiters(slotName);
      };
      slot.element.onerror = () => {
        if (slot.assetFile !== file) return;
        clearAccessoryAssetLoadTimer(slotName);
        slot.assetReady = false;
        slot.assetSettled = true;
        hideAccessory(slotName);
        noteAccessoryDiagnostic(slotName, file, "asset-load-failed");
        flushAccessoryAssetWaiters(slotName);
      };
      const loadTimer = setTimeout(() => {
        if (slot.assetLoadTimer !== loadTimer || slot.assetFile !== file) return;
        slot.assetLoadTimer = null;
        slot.assetReady = false;
        slot.assetSettled = true;
        hideAccessory(slotName);
        noteAccessoryDiagnostic(slotName, file, "asset-load-timeout");
        flushAccessoryAssetWaiters(slotName);
      }, ACCESSORY_SETTLE_TIMEOUT_MS);
      slot.assetLoadTimer = loadTimer;
      const assetUrl = `../assets/accessories/${file}`;
      // The mouth slot uses a document-backed <object> so low-power mode can pause
      // and resume its bounded SMIL timeline through contentDocument. The static
      // head slot remains a cheaper <img>.
      if (slot.element.tagName === "OBJECT") slot.element.data = assetUrl;
      else slot.element.src = assetUrl;
      return false;
    }

    function shouldWaitForAccessoryAsset(slotName, file, state) {
      const slot = getAccessorySlot(slotName);
      if (!slot || !slot.supported || slot.payload.id === "none") return false;
      const descriptor = getAccessoryDescriptor(slotName, file, state);
      if (!descriptor || descriptor.visibility === "hidden") return false;
      ensureAccessoryAsset(slotName);
      return !slot.assetSettled;
    }

    function deferSwapUntilAccessorySettles(file, state, next, callback) {
      const waitingSlots = ACCESSORY_SLOT_NAMES.filter((slotName) =>
        shouldWaitForAccessoryAsset(slotName, file, state)
      );
      if (waitingSlots.length === 0) return false;
      if (next.__clawdWaitingForAccessory) return true;
      next.__clawdWaitingForAccessory = true;
      let settled = false;
      let remaining = waitingSlots.length;
      const resume = () => {
        if (settled) return;
        remaining--;
        if (remaining > 0) return;
        settled = true;
        next.__clawdWaitingForAccessory = false;
        callback();
      };
      for (const slotName of waitingSlots) {
        const slot = getAccessorySlot(slotName);
        const waiter = {
          callback: resume,
          timer: setTimeout(() => {
            const index = slot.assetWaiters.indexOf(waiter);
            if (index >= 0) slot.assetWaiters.splice(index, 1);
            resume();
          }, ACCESSORY_SETTLE_TIMEOUT_MS),
        };
        slot.assetWaiters.push(waiter);
      }
      return true;
    }

    function getCurrentAccessoryContext(slotName) {
      const slot = getAccessorySlot(slotName);
      if (!slot || !slot.supported || !slot.attachments) return null;
      if (!slot.payload || slot.payload.id === "none" || !slot.payload.assetFile) return null;
      if (!rt.clawdEl || !rt.clawdEl.isConnected || !rt.currentDisplayedSvg) return null;
      const descriptor = getAccessoryDescriptor(
        slotName,
        rt.currentDisplayedSvg,
        rt.currentDisplayedState
      );
      if (!descriptor || typeof descriptor !== "object") return null;
      return {
        slotName,
        slot,
        file: rt.currentDisplayedSvg,
        state: rt.currentDisplayedState,
        media: rt.clawdEl,
        descriptor,
      };
    }

    function computeStaticAccessoryLayout(context) {
      if (!accessoryLayout || typeof accessoryLayout.computeStaticAccessoryLayout !== "function")
        return null;
      const frame = context.descriptor.staticFrame;
      const mediaBox = getMediaLayoutBox(context.media);
      const viewBox = deps.resolveViewBox(context.state, context.file);
      const stageSize = getAccessoryStageSize();
      if (!frame || !mediaBox || !viewBox || !stageSize) return null;
      return accessoryLayout.computeStaticAccessoryLayout({
        mediaBox,
        viewBox,
        frame,
        accessory: context.slot.payload,
        stageSize,
      });
    }

    // getCTM() answers in the nested document's CSS pixels, and the root zoom makes
    // those 1 / zoom times as many as the page's.
    function scaleCtmToPagePixels(matrix, svgDoc) {
      const zoom = displayScaleZoomByDocument.get(svgDoc);
      if (!zoom) return matrix;
      return {
        a: matrix.a * zoom,
        b: matrix.b * zoom,
        c: matrix.c * zoom,
        d: matrix.d * zoom,
        e: matrix.e * zoom,
        f: matrix.f * zoom,
      };
    }

    function computeFollowAccessoryLayout(context) {
      if (!accessoryLayout || typeof accessoryLayout.computeDynamicAccessoryLayout !== "function")
        return null;
      const followTarget = context.descriptor.followTarget;
      if (!followTarget || !followTarget.frame) return null;
      if (!/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(followTarget.id || "")) return null;
      if (!context.media || context.media.tagName !== "OBJECT") return null;
      let target;
      let matrix;
      try {
        const doc = context.media.contentDocument;
        target = doc && doc.getElementById(followTarget.id);
        matrix = target && typeof target.getCTM === "function" ? target.getCTM() : null;
        if (matrix) matrix = scaleCtmToPagePixels(matrix, doc);
      } catch {
        return null;
      }
      if (!target || !matrix) return null;
      const mediaBox = getMediaLayoutBox(context.media);
      const stageSize = getAccessoryStageSize();
      if (!mediaBox || !stageSize) return null;
      return accessoryLayout.computeDynamicAccessoryLayout({
        mediaOffset: { x: mediaBox.x, y: mediaBox.y },
        matrix,
        frame: followTarget.frame,
        accessory: context.slot.payload,
        normalizeReflection: followTarget.normalizeReflection,
        stageSize,
      });
    }

    function applyAccessoryLayout(context, layout) {
      const slot = context && context.slot;
      if (!slot || !slot.element || !slot.assetReady || !layout) return false;
      const unchanged =
        accessoryLayout &&
        typeof accessoryLayout.layoutsEqual === "function" &&
        accessoryLayout.layoutsEqual(slot.lastLayout, layout);
      if (!unchanged) {
        const matrix = layout.matrix;
        slot.element.style.width = `${layout.width}px`;
        slot.element.style.height = `${layout.height}px`;
        slot.element.style.transform = `matrix(${matrix.a}, ${matrix.b}, ${matrix.c}, ${matrix.d}, ${matrix.e}, ${matrix.f})`;
        slot.lastLayout = layout;
      }
      slot.element.style.filter = "none";
      // hideAccessory() pauses object-backed assets. Restore this document to the
      // page's pause state before making it visible again.
      deps.setAccessorySvgLowPowerPaused(context.slotName, rt.lowPowerSvgPaused || rt.petHidden);
      slot.element.style.visibility = "visible";
      slot.element.style.display = "block";
      return true;
    }

    function getSampledMediaDelayMs(media) {
      try {
        const doc = media.contentDocument;
        const sampled = doc && discreteSamplingFollowByDocument.get(doc);
        if (!sampled || rt._useLayeredTracking) return null;
        // Cursor tracking moves the body through a transition between grid points.
        // A one-shot that stays in the list after it finished no longer moves it.
        const bodyAnimations =
          rt.bodyTarget && rt.bodyTarget.ownerDocument === doc ? rt.bodyTarget.getAnimations() : [];
        if (bodyAnimations.some((entry) => entry.playState !== "finished")) return null;
        const { animation, oneShots, stepMs } = sampled;
        // One-shot entrances move the document until they land; afterwards the
        // grid is the only thing still changing the picture.
        if (oneShots.some((oneShot) => oneShot.playState !== "finished")) return null;
        if (animation.playState !== "running" || !Number.isFinite(animation.startTime)) return null;
        return stepMs - (animation.currentTime % stepMs);
      } catch {
        return null;
      }
    }

    function accessoryFollowTick(slotName, expectedKey) {
      const slot = getAccessorySlot(slotName);
      if (!slot) return;
      slot.raf = null;
      if (document.hidden === true || deps.shouldSuppressPassiveTrackingForLowPower()) return;
      const context = getCurrentAccessoryContext(slotName);
      if (!context || context.descriptor.visibility === "hidden") {
        hideAccessory(slotName);
        return;
      }
      const follow = context.descriptor.followTarget;
      const key = follow ? `${context.file}|${slot.payload.id}|${follow.id}` : null;
      if (!key || key !== expectedKey || key !== slot.followKey) {
        refreshAccessoryLayout(slotName);
        return;
      }
      const layout = computeFollowAccessoryLayout(context);
      if (!layout) {
        noteAccessoryDiagnostic(slotName, context.file, `follow-target-unavailable:${follow.id}`);
        cancelAccessoryFollow(slotName);
        applyAccessoryLayout(context, computeStaticAccessoryLayout(context));
        return;
      }
      applyAccessoryLayout(context, layout);
      const delayMs = getSampledMediaDelayMs(context.media);
      if (delayMs != null) {
        slot.followTimer = setTimeout(() => {
          slot.followTimer = null;
          slot.raf = requestAnimationFrame(() => accessoryFollowTick(slotName, expectedKey));
        }, delayMs);
      } else {
        slot.raf = requestAnimationFrame(() => accessoryFollowTick(slotName, expectedKey));
      }
    }

    function startAccessoryFollow(context) {
      const { slotName, slot } = context;
      const follow = context.descriptor.followTarget;
      if (!follow || rt.petHidden || deps.shouldSuppressPassiveTrackingForLowPower()) return;
      const key = `${context.file}|${slot.payload.id}|${follow.id}`;
      cancelAccessoryFollow(slotName);
      slot.followKey = key;
      slot.raf = requestAnimationFrame(() => accessoryFollowTick(slotName, key));
    }

    // ── Juggling front layer ─────────────────────────────────────────────────
    // Only the built-in Clawd scene shares its ball geometry with this copy.
    // Clawd uses no media fades here, so one committed document drives the layer.
    const JUGGLING_SOURCE_URL = "../assets/svg/clawd-working-juggling.svg";
    const JUGGLING_FRONT_URL = "../assets/juggling/clawd-juggling-front.svg";
    // Allow a slow cold load. On timeout, the original balls keep playing behind
    // the hat until a new media commit can try the copy again.
    const JUGGLING_FRONT_LOAD_TIMEOUT_MS = 3000;
    const jugglingFront = {
      media: null,
      sourceDocument: null,
      targetLoaded: false,
      target: null,
      visible: false,
      failed: null,
      token: 0,
      loadToken: null,
      timer: null,
      raf: null,
      waitStartedAt: null,
      transforms: [],
    };

    function getJugglingFrontLayer() {
      return document.getElementById("pet-balls-layer");
    }

    function getJugglingFrontObject() {
      return document.getElementById("clawd-balls");
    }

    function headAccessoryVisibleNow() {
      const slot = getAccessorySlot("head");
      if (!slot || !slot.supported || !slot.element || !slot.assetReady) return false;
      if (!slot.payload || slot.payload.id === "none" || !slot.payload.assetFile) return false;
      // The page hides descendants via CSS. Keep the binding while the hat itself
      // is still laid out, so resizing a hidden pet doesn't reload the copy.
      const { visibility, display } = slot.element.style;
      return visibility !== "hidden" && display !== "none";
    }

    function getJugglingFrontMedia() {
      if (!rt.clawdEl || rt.clawdEl.tagName !== "OBJECT" || !rt.clawdEl.isConnected) return null;
      if (
        rt.currentDisplayedAssetUrl !== JUGGLING_SOURCE_URL ||
        jugglingFront.failed === rt.clawdEl
      )
        return null;
      return headAccessoryVisibleNow() ? rt.clawdEl : null;
    }

    function shouldPauseJugglingFront() {
      return (
        rt.petHidden || document.hidden === true || deps.shouldSuppressPassiveTrackingForLowPower()
      );
    }

    function applyPetTintToJugglingFront(front = getJugglingFrontObject()) {
      if (front) front.style.filter = rt._petTintSupported ? rt._petTintPayload.filter : "";
    }

    function alignJugglingFrontObject(media, front) {
      if (!media.style.width) return false;
      // The layers share a local origin and size. Copy the CSS values so that
      // both inherit the same ancestor flips and transforms.
      for (const property of ["left", "top", "bottom", "width", "height"]) {
        const value = media.style[property];
        if (front.style[property] !== value) front.style[property] = value;
      }
      return true;
    }

    function hideJugglingFrontObject(front) {
      if (front.style.visibility !== "hidden") front.style.visibility = "hidden";
      jugglingFront.visible = false;
    }

    function cancelJugglingFrontLoop() {
      jugglingFront.token++;
      if (jugglingFront.timer != null) clearTimeout(jugglingFront.timer);
      if (jugglingFront.raf != null) cancelAnimationFrame(jugglingFront.raf);
      jugglingFront.timer = null;
      jugglingFront.raf = null;
    }

    function stopJugglingFrontLayer() {
      if (!jugglingFront.media) return;
      cancelJugglingFrontLoop();
      jugglingFront.media = null;
      jugglingFront.sourceDocument = null;
      jugglingFront.targetLoaded = false;
      jugglingFront.target = null;
      jugglingFront.loadToken = null;
      jugglingFront.transforms = [];
      const layer = getJugglingFrontLayer();
      const front = getJugglingFrontObject();
      if (layer) layer.style.display = "none";
      if (front) {
        hideJugglingFrontObject(front);
        front.onload = null;
        front.onerror = null;
        try {
          front.data = "";
        } catch {}
      }
    }

    function failJugglingFrontLayer() {
      jugglingFront.failed = jugglingFront.media;
      stopJugglingFrontLayer();
    }

    function bindJugglingFrontLayer(media, layer, front) {
      stopJugglingFrontLayer();
      jugglingFront.media = media;
      jugglingFront.waitStartedAt = null;
      // The loop may pause while the object loads. Its events stay current until
      // the binding itself is retired.
      const loadToken = ++jugglingFront.token;
      jugglingFront.loadToken = loadToken;
      hideJugglingFrontObject(front);
      front.onload = () => {
        if (jugglingFront.loadToken !== loadToken) return;
        hideJugglingFrontObject(front);
        jugglingFront.targetLoaded = true;
        jugglingFront.target = null;
        jugglingFront.transforms = [];
      };
      front.onerror = () => {
        if (jugglingFront.loadToken !== loadToken) return;
        failJugglingFrontLayer();
      };
      // Chromium needs a mounted object to create its document. Hide the object
      // itself until all three positions have been copied.
      layer.style.display = "block";
      try {
        front.data = JUGGLING_FRONT_URL + "?_t=" + loadToken;
      } catch {
        failJugglingFrontLayer();
      }
    }

    function getJugglingDocument(object) {
      try {
        return object.contentDocument;
      } catch {
        return null;
      }
    }

    function getJugglingFrontPackets(front) {
      if (!jugglingFront.targetLoaded) return null;
      const doc = getJugglingDocument(front);
      if (!doc) return null;
      const target = jugglingFront.target;
      if (target) return doc === target.document ? target.packets : null;
      try {
        // The current load handler can run before contentDocument stops returning
        // the previous binding's SVG. Only cache the document for this URL.
        if (doc.URL !== new URL(front.data, document.baseURI).href) return null;
        const packets = doc.querySelectorAll(".packet");
        if (packets.length !== 3) return null;
        jugglingFront.target = { document: doc, packets };
        return packets;
      } catch {
        return null;
      }
    }

    function copyJugglingPackets(sourceDocument, targetPackets) {
      try {
        const packets = sourceDocument.querySelectorAll(".packet");
        if (packets.length !== 3) return false;
        const transforms = Array.from(packets, (packet) => {
          const { transform } = window.getComputedStyle(packet);
          return transform === "none" ? "" : transform;
        });
        transforms.forEach((transform, index) => {
          if (jugglingFront.transforms[index] !== transform) {
            targetPackets[index].setAttribute("transform", transform);
          }
        });
        jugglingFront.transforms = transforms;
        return true;
      } catch {
        return false;
      }
    }

    function jugglingFrontTick(front, token) {
      if (jugglingFront.token !== token) return;
      jugglingFront.raf = null;
      if (shouldPauseJugglingFront()) {
        cancelJugglingFrontLoop();
        return;
      }
      const media = getJugglingFrontMedia();
      // A commit can retire the source before a scheduled callback gets to run.
      if (!media || media !== jugglingFront.media) {
        syncJugglingFrontLayer();
        return;
      }
      const sourceDocument = getJugglingDocument(media);
      if (sourceDocument && sourceDocument !== jugglingFront.sourceDocument) {
        hideJugglingFrontObject(front);
        // A missing document can be transient. Only a replacement starts a new wait.
        if (jugglingFront.sourceDocument) jugglingFront.waitStartedAt = null;
        jugglingFront.sourceDocument = sourceDocument;
        jugglingFront.transforms = [];
      }

      const targetPackets = getJugglingFrontPackets(front);
      const copied =
        sourceDocument && targetPackets && copyJugglingPackets(sourceDocument, targetPackets);
      if (!copied) {
        hideJugglingFrontObject(front);
        // A committed object may expose its SVG document after the commit, just
        // as it can for discrete sampling. Give both documents time to arrive.
        const now = performance.now();
        jugglingFront.waitStartedAt ??= now;
        if (now - jugglingFront.waitStartedAt >= JUGGLING_FRONT_LOAD_TIMEOUT_MS) {
          failJugglingFrontLayer();
          return;
        }
      } else {
        jugglingFront.waitStartedAt = null;
        if (!jugglingFront.visible) {
          front.style.visibility = "visible";
          jugglingFront.visible = true;
        }
      }

      const tick = () => jugglingFrontTick(front, token);
      const delayMs = copied ? getSampledMediaDelayMs(media) : null;
      if (delayMs != null) {
        jugglingFront.timer = setTimeout(() => {
          if (jugglingFront.token !== token) return;
          jugglingFront.timer = null;
          jugglingFront.raf = requestAnimationFrame(tick);
        }, delayMs);
      } else {
        jugglingFront.raf = requestAnimationFrame(tick);
      }
    }

    function syncJugglingFrontLayer() {
      if (jugglingFront.failed !== rt.clawdEl) jugglingFront.failed = null;
      const layer = getJugglingFrontLayer();
      const front = getJugglingFrontObject();
      const media = getJugglingFrontMedia();
      if (!layer || !front || !media) {
        stopJugglingFrontLayer();
        return;
      }
      if (jugglingFront.media !== media) bindJugglingFrontLayer(media, layer, front);
      if (jugglingFront.media !== media) return;
      applyPetTintToJugglingFront(front);
      if (!alignJugglingFrontObject(media, front)) {
        hideJugglingFrontObject(front);
        cancelJugglingFrontLoop();
        return;
      }
      if (shouldPauseJugglingFront()) {
        if (jugglingFront.timer != null || jugglingFront.raf != null) cancelJugglingFrontLoop();
        return;
      }
      if (jugglingFront.timer == null && jugglingFront.raf == null) {
        const { token } = jugglingFront;
        jugglingFront.raf = requestAnimationFrame(() => jugglingFrontTick(front, token));
      }
    }

    function refreshAccessoryLayout(slotName = null) {
      try {
        if (slotName) refreshAccessorySlotLayout(slotName);
        else for (const name of ACCESSORY_SLOT_NAMES) refreshAccessorySlotLayout(name);
      } finally {
        syncJugglingFrontLayer();
      }
    }

    function refreshAccessorySlotLayout(slotName) {
      cancelAccessoryFollow(slotName);
      const context = getCurrentAccessoryContext(slotName);
      if (!context || context.descriptor.visibility === "hidden") {
        hideAccessory(slotName, { syncFront: false });
        return;
      }
      if (!ensureAccessoryAsset(slotName)) {
        // A pending <object> must remain mounted for Chromium to load its nested
        // document. It is already visibility:hidden, so there is no pre-layout
        // flash. Failed/timed-out assets are settled and stay fully hidden.
        if (context.slot.assetSettled) hideAccessory(slotName, { syncFront: false });
        return;
      }

      const follow = context.descriptor.followTarget;
      if (follow && context.media.tagName === "OBJECT") {
        const dynamicLayout = computeFollowAccessoryLayout(context);
        if (dynamicLayout) {
          applyAccessoryLayout(context, dynamicLayout);
          startAccessoryFollow(context);
          return;
        }
        noteAccessoryDiagnostic(slotName, context.file, `follow-target-unavailable:${follow.id}`);
      }
      const staticLayout = computeStaticAccessoryLayout(context);
      if (!applyAccessoryLayout(context, staticLayout)) {
        hideAccessory(slotName, { syncFront: false });
        noteAccessoryDiagnostic(slotName, context.file, "static-layout-unavailable");
      }
    }

    function applyAccessorySlotPayload(slotName, payload) {
      const slot = getAccessorySlot(slotName);
      if (!slot) return;
      const next = normalizeAccessoryPayload(payload);
      const fileChanged = next.assetFile !== slot.assetFile;
      slot.payload = next;
      if (next.id === "none" || !slot.supported) {
        clearAccessoryRuntime(slotName, { clearAsset: true });
        return;
      }
      if (fileChanged) clearAccessoryRuntime(slotName, { clearAsset: true });
      refreshAccessoryLayout(slotName);
    }

    function setAccessorySlotsSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== "object") return false;
      if (snapshot.themeId !== rt._accessoryThemeId) return false;
      if (!Number.isSafeInteger(snapshot.accessoryGeneration) || snapshot.accessoryGeneration < 0)
        return false;
      if (snapshot.accessoryGeneration < rt._lastAccessoryGeneration) return false;
      if (!snapshot.payloads || typeof snapshot.payloads !== "object") return false;
      rt._lastAccessoryGeneration = snapshot.accessoryGeneration;
      for (const slotName of ACCESSORY_SLOT_NAMES) {
        applyAccessorySlotPayload(slotName, snapshot.payloads[slotName]);
      }
      refreshAccessoryMediaChannel();
      return true;
    }

    if (window.electronAPI && typeof window.electronAPI.onPetAccessorySlotsChange === "function") {
      window.electronAPI.onPetAccessorySlotsChange(setAccessorySlotsSnapshot);
    }

    if (document && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden === true) {
          for (const slotName of ACCESSORY_SLOT_NAMES) cancelAccessoryFollow(slotName);
          cancelJugglingFrontLoop();
        } else {
          refreshAccessoryLayout();
        }
      });
    }

    if (window && typeof window.addEventListener === "function") {
      window.addEventListener("resize", () => refreshAccessoryLayout());
      window.addEventListener("beforeunload", () => {
        clearAllAccessoryRuntimes({ clearAsset: true });
        deps.clearTestReactionVisuals();
      });
    }

    function refreshAccessoryMediaChannel() {
      if (rt.pendingNext && rt.pendingSvgFile) {
        const pendingState = deps.getPendingSwapState(rt.pendingNext, rt.currentState);
        const wantsObject = deps.needsObjectChannel(pendingState, rt.pendingSvgFile);
        const pendingIsObject = rt.pendingNext.tagName === "OBJECT";
        if (wantsObject !== pendingIsObject) {
          const file = rt.pendingSvgFile;
          const visualRequest = rt.pendingNext.__clawdVisualRequest || null;
          const fallbackFromObject = rt.pendingNext.__clawdFallbackFromObject === true;
          deps.cancelPendingSwap("channel-refresh", { retainedRequest: visualRequest });
          deps.detachEyeTracking();
          deps.swapToFile(file, pendingState, undefined, { visualRequest, fallbackFromObject });
          return true;
        }
      }
      // A correctly-channelled pending swap already represents the newest state.
      // Do not let the older displayed file cancel and replace it merely because
      // that displayed element still needs a channel correction.
      if (rt.pendingNext) return false;
      if (!rt.clawdEl || !rt.clawdEl.isConnected || !rt.currentDisplayedSvg) return false;
      const wantsObject = deps.needsObjectChannel(rt.currentDisplayedState, rt.currentDisplayedSvg);
      const currentIsObject = rt.clawdEl.tagName === "OBJECT";
      if (wantsObject === currentIsObject) return false;
      deps.cancelPendingSwap();
      deps.detachEyeTracking();
      deps.swapToFile(rt.currentDisplayedSvg, rt.currentDisplayedState);
      return true;
    }

    function initConfig() {
      const configuredSlots =
        rt.tc.accessorySlots && typeof rt.tc.accessorySlots === "object"
          ? rt.tc.accessorySlots
          : null;
      rt._accessoryThemeId =
        configuredSlots &&
        (configuredSlots.themeId === null || typeof configuredSlots.themeId === "string")
          ? configuredSlots.themeId
          : null;
      rt._lastAccessoryGeneration =
        configuredSlots &&
        Number.isSafeInteger(configuredSlots.accessoryGeneration) &&
        configuredSlots.accessoryGeneration >= 0
          ? configuredSlots.accessoryGeneration
          : 0;
      for (const slotName of ACCESSORY_SLOT_NAMES) {
        const slot = _accessorySlots[slotName];
        const configured = configuredSlots && configuredSlots[slotName];
        const legacyHead = slotName === "head" && !configuredSlots;
        slot.supported = configured
          ? configured.supported === true
          : legacyHead && rt.tc.accessorySupported === true;
        slot.attachments = slot.supported
          ? (configured && configured.attachments) ||
            (legacyHead && rt.tc.accessoryAttachments) ||
            null
          : null;
        slot.payload = normalizeAccessoryPayload(
          (configured && configured.payload) || (legacyHead && rt.tc.accessoryPayload)
        );
      }
      for (const slotName of ACCESSORY_SLOT_NAMES) {
        const slot = _accessorySlots[slotName];
        if (slot.supported && slot.payload.id !== "none") ensureAccessoryAsset(slotName);
      }
    }

    return {
      ACCESSORY_SLOT_NAMES,
      _accessorySlots,
      jugglingFront,
      initConfig,
      normalizeAccessoryPayload,
      getAccessorySlot,
      cancelAccessoryFollow,
      hideAccessory,
      clearAccessoryAssetLoadTimer,
      flushAccessoryAssetWaiters,
      clearAccessoryRuntime,
      clearAllAccessoryRuntimes,
      noteAccessoryDiagnostic,
      getAccessoryDescriptor,
      getAccessoryStageSize,
      getMediaLayoutBox,
      ensureAccessoryAsset,
      shouldWaitForAccessoryAsset,
      deferSwapUntilAccessorySettles,
      getCurrentAccessoryContext,
      computeStaticAccessoryLayout,
      scaleCtmToPagePixels,
      computeFollowAccessoryLayout,
      applyAccessoryLayout,
      getSampledMediaDelayMs,
      accessoryFollowTick,
      startAccessoryFollow,
      applyPetTintToJugglingFront,
      cancelJugglingFrontLoop,
      stopJugglingFrontLayer,
      syncJugglingFrontLayer,
      refreshAccessoryLayout,
      refreshAccessorySlotLayout,
      applyAccessorySlotPayload,
      setAccessorySlotsSnapshot,
      refreshAccessoryMediaChannel,
    };
  }

  root.ClawdRendererAccessories = { create };
})(typeof globalThis !== "undefined" ? globalThis : window);
