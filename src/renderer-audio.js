"use strict";

(function initRendererAudio(root) {
  function create() {
    // --- Sound playback (IPC from main, receives { url, volume } from theme) ---
    const _audioCache = {};
    const AUDIO_WARMUP_STALE_MS = 10000;
    const AUDIO_WARMUP_DELAY_MS = 50;
    const AUDIO_WARMUP_VOLUME = 0.001;
    let _lastAudioWarmupAt = 0;

    function reportSoundPlaybackError(phase, err) {
      const message = err && err.message ? err.message : String(err || "unknown");
      if (window.electronAPI && typeof window.electronAPI.reportSoundPlaybackError === "function") {
        window.electronAPI.reportSoundPlaybackError({ phase, message });
        return;
      }
      try {
        console.warn(`Clawd sound ${phase} failed:`, message);
      } catch {}
    }

    function cacheAudio(url) {
      if (typeof url !== "string" || !url) return null;
      let audio = _audioCache[url];
      const created = !audio;
      if (!audio) {
        audio = new Audio(url);
        audio.preload = "auto";
        _audioCache[url] = audio;
      }
      if (created) {
        try {
          audio.load();
        } catch {}
      }
      return audio;
    }

    function normalizeSoundUrls(payload) {
      const raw = Array.isArray(payload)
        ? payload
        : payload && Array.isArray(payload.urls)
          ? payload.urls
          : [];
      return raw.filter((url) => typeof url === "string" && url);
    }

    function warmAudioOutput(url, { force = false } = {}) {
      const now = Date.now();
      if (!force && now - _lastAudioWarmupAt < AUDIO_WARMUP_STALE_MS) {
        return Promise.resolve();
      }
      if (!url) return Promise.resolve();
      _lastAudioWarmupAt = now;

      const primer = new Audio(url);
      primer.preload = "auto";
      primer.volume = AUDIO_WARMUP_VOLUME;
      return primer
        .play()
        .then(
          () =>
            new Promise((resolve) => {
              setTimeout(() => {
                try {
                  primer.pause();
                } catch {}
                resolve();
              }, AUDIO_WARMUP_DELAY_MS);
            })
        )
        .catch((err) => {
          reportSoundPlaybackError("warmup", err);
        });
    }

    if (window.electronAPI && typeof window.electronAPI.onPreloadSounds === "function") {
      window.electronAPI.onPreloadSounds((payload) => {
        const urls = normalizeSoundUrls(payload);
        // biome-ignore lint/suspicious/useIterableCallbackReturn: pre-existing
        urls.forEach((url) => cacheAudio(url));
      });
    }

    window.electronAPI.onPlaySound((payload) => {
      const url = typeof payload === "string" ? payload : payload && payload.url;
      const volume =
        typeof payload === "object" && payload && typeof payload.volume === "number"
          ? Math.max(0, Math.min(1, payload.volume))
          : 1;
      if (!url) return;
      // Preview URLs carry a `_t=` cache-buster so every click is a fresh URL;
      // caching them would grow the map unboundedly (one entry per preview click)
      // for no benefit since the URL will never be requested again. Only cache
      // real playback URLs.
      const isPreview = url.includes("_t=");
      const audio = isPreview ? new Audio(url) : cacheAudio(url);
      if (!audio) return;
      if (isPreview) audio.preload = "auto";
      warmAudioOutput(url).then(() => {
        audio.volume = volume;
        audio.currentTime = 0;
        audio.play().catch((err) => reportSoundPlaybackError("play", err));
      });
    });
    // Same-extension override replacement overwrites the file on disk without
    // changing the URL, so the cached Audio object keeps its old buffered data.
    // Main sends this after a successful pick so the next playback re-loads.
    window.electronAPI.onInvalidateSoundCache((url) => {
      if (typeof url === "string" && url) delete _audioCache[url];
    });

    return {
      reportSoundPlaybackError,
      cacheAudio,
      normalizeSoundUrls,
      warmAudioOutput,
      invalidateSoundCache(url) {
        if (typeof url === "string" && url) delete _audioCache[url];
      },
    };
  }

  root.ClawdRendererAudio = { create };
})(typeof globalThis !== "undefined" ? globalThis : window);
