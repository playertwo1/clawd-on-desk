"use strict";

const { validateThemeShape } = require("../theme-loader");

function checkThemeHealth(options = {}) {
  const prefs = options.prefs || {};
  const themeId = options.themeId || prefs.theme || "clawd";
  const variantMap = prefs.themeVariant || {};
  const variant = options.variant || variantMap[themeId] || "default";
  const overrides =
    options.overrides !== undefined
      ? options.overrides
      : (prefs.themeOverrides && prefs.themeOverrides[themeId]) || null;
  const validate = options.validateThemeShape || validateThemeShape;
  const result = validate(themeId, { variant, overrides });

  if (!result.ok) {
    const errors = result.errors.join("; ");
    return {
      id: "theme-health",
      status: "fail",
      level: "warning",
      detail: errors,
      detailKey: "doctorDetailThemeInvalid",
      detailParams: { theme: String(themeId), errors },
      textHint: "Open Settings -> Theme and switch to the default 'clawd' theme.",
      hintKey: "doctorHintThemeInvalid",
      themeId,
      variant,
      result,
    };
  }

  const resolvedVariant = result.resolvedVariant || variant;
  return {
    id: "theme-health",
    status: "pass",
    level: null,
    detail: `${themeId} (${resolvedVariant}) validated`,
    detailKey: "doctorDetailThemeValid",
    detailParams: { theme: String(themeId), variant: String(resolvedVariant) },
    themeId,
    variant,
    result,
  };
}

module.exports = { checkThemeHealth };
