"use strict";

// Shared BCP 47 document language helper for Electron renderer surfaces,
// main-process inline HTML dialogs, and i18n utilities (WCAG 2.2 SC 3.1.1 / H57).

(function initDocumentLang(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ClawdDocumentLang = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function factory() {
  const SUPPORTED_LANGS = Object.freeze(["en", "zh", "zh-TW", "ko", "ja", "pt-BR", "es"]);
  const SUPPORTED_LANG_SET = new Set(SUPPORTED_LANGS);

  function normalizeHtmlLang(lang) {
    if (typeof lang !== "string") return "en";
    const trimmed = lang.trim();
    if (!trimmed) return "en";
    return SUPPORTED_LANG_SET.has(trimmed) ? trimmed : "en";
  }

  function syncDocumentLang(lang, doc) {
    const normalized = normalizeHtmlLang(lang);
    const targetDoc = doc || (typeof document !== "undefined" ? document : null);
    if (targetDoc && targetDoc.documentElement && targetDoc.documentElement.lang !== normalized) {
      targetDoc.documentElement.lang = normalized;
    }
    return normalized;
  }

  return {
    SUPPORTED_LANGS,
    normalizeHtmlLang,
    syncDocumentLang,
  };
});
