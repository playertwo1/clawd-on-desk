"use strict";

(() => {
  const titleEl = document.getElementById("resumeTitle");
  const labelEl = document.getElementById("resumeLabel");
  const inputEl = document.getElementById("sid");
  const formEl = document.getElementById("resumeForm");
  const cancelBtn = document.getElementById("cancelBtn");
  const confirmBtn = document.getElementById("confirmBtn");

  function syncDocumentLang(lang) {
    const helper =
      (typeof window !== "undefined" && window.ClawdDocumentLang) || globalThis.ClawdDocumentLang;
    if (helper && typeof helper.syncDocumentLang === "function") {
      return helper.syncDocumentLang(lang, document);
    }
    if (helper && typeof helper.setDocumentLang === "function") {
      return helper.setDocumentLang(lang);
    }
    const normalized = typeof lang === "string" && lang.trim() ? lang.trim() : "en";
    if (document && document.documentElement) {
      document.documentElement.lang = normalized;
    }
    return normalized;
  }

  function applyConfig(config) {
    if (!config || typeof config !== "object") return;
    syncDocumentLang(config.lang);
    if (typeof config.title === "string" && config.title) {
      document.title = config.title;
      if (titleEl) titleEl.textContent = config.title;
    }
    if (typeof config.hint === "string" && config.hint) {
      if (labelEl) labelEl.textContent = config.hint;
      if (inputEl) inputEl.placeholder = config.hint;
    }
    if (typeof config.confirmLabel === "string" && config.confirmLabel && confirmBtn) {
      confirmBtn.textContent = config.confirmLabel;
    }
    if (typeof config.cancelLabel === "string" && config.cancelLabel && cancelBtn) {
      cancelBtn.textContent = config.cancelLabel;
    }
  }

  function submitCurrentValue() {
    if (window.resumeSessionAPI && typeof window.resumeSessionAPI.submit === "function") {
      window.resumeSessionAPI.submit(inputEl ? inputEl.value : "");
    }
  }

  function cancelDialog() {
    if (window.resumeSessionAPI && typeof window.resumeSessionAPI.cancel === "function") {
      window.resumeSessionAPI.cancel();
    }
  }

  if (formEl) {
    formEl.addEventListener("submit", (event) => {
      event.preventDefault();
      submitCurrentValue();
    });
  }

  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      cancelDialog();
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelDialog();
    }
  });

  if (window.resumeSessionAPI && typeof window.resumeSessionAPI.getConfig === "function") {
    Promise.resolve(window.resumeSessionAPI.getConfig())
      .then((config) => {
        applyConfig(config);
        if (inputEl && typeof inputEl.focus === "function") {
          inputEl.focus();
        }
      })
      .catch(() => {});
  }
})();
