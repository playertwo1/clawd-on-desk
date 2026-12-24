"use strict";

const bridge = window.resumeSessionDialog;
const dialogTitle = document.getElementById("dialog-title");
const sidLabel = document.getElementById("sid-label");
const sidInput = document.getElementById("sid");
const cancelButton = document.getElementById("cancel");
const okButton = document.getElementById("ok");

function syncDocumentLang(lang) {
  const helper = globalThis.ClawdDocumentLang;
  if (helper && typeof helper.syncDocumentLang === "function") {
    return helper.syncDocumentLang(lang, document);
  }
  const normalized = typeof lang === "string" && lang.trim() ? lang.trim() : "en";
  document.documentElement.lang = normalized;
  return normalized;
}

function submit(value) {
  if (bridge && typeof bridge.submit === "function") {
    bridge.submit(value);
  }
}

if (bridge && typeof bridge.onState === "function") {
  bridge.onState((state = {}) => {
    const titleText =
      typeof state.title === "string" && state.title ? state.title : "Resume Session";
    const labelText =
      typeof state.label === "string" && state.label
        ? state.label
        : typeof state.placeholder === "string" && state.placeholder
          ? state.placeholder
          : "Enter Session ID";
    const placeholderText = typeof state.placeholder === "string" ? state.placeholder : labelText;
    const cancelText =
      typeof state.cancelLabel === "string" && state.cancelLabel ? state.cancelLabel : "Cancel";
    const confirmText =
      typeof state.confirmLabel === "string" && state.confirmLabel ? state.confirmLabel : "OK";

    syncDocumentLang(state.lang);
    document.title = titleText;
    dialogTitle.textContent = titleText;
    sidLabel.textContent = labelText;
    sidInput.placeholder = placeholderText;
    cancelButton.textContent = cancelText;
    okButton.textContent = confirmText;
    sidInput.focus();
  });
}

if (bridge && typeof bridge.ready === "function") {
  bridge.ready();
}

cancelButton.addEventListener("click", () => submit(null));
okButton.addEventListener("click", () => submit(sidInput.value));

sidInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    submit(sidInput.value);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    submit(null);
  }
});
