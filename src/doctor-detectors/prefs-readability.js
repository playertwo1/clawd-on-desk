"use strict";

function checkPrefsReadability(options = {}) {
  if (options.recoveryBackupFailed === true) {
    return {
      id: "prefs-readability",
      status: "critical",
      level: "critical",
      reason: "prefs-recovery-backup-failed",
      detail:
        "Invalid preferences could not be backed up, so the original file was kept unchanged. Settings writes, agent events, and approvals are paused. Repair or move clawd-prefs.json, then restart Clawd.",
      detailKey: "doctorDetailPrefsBackupFailed",
      textHint: "Repair or move clawd-prefs.json, then restart Clawd.",
      hintKey: "doctorHintPrefsBackupFailed",
    };
  }
  if (options.readFailure === true) {
    return {
      id: "prefs-readability",
      status: "critical",
      level: "critical",
      reason: "prefs-read-failure",
      detail:
        "The preferences file could not be read. Agent events and approvals are paused to protect the existing file. Restore file access, then restart Clawd.",
      detailKey: "doctorDetailPrefsReadFailure",
      textHint: "Restore file access to clawd-prefs.json, then restart Clawd.",
      hintKey: "doctorHintPrefsReadFailure",
    };
  }
  if (options.recovered === true) {
    return {
      id: "prefs-readability",
      status: "critical",
      level: "critical",
      reason: "prefs-recovered",
      detail:
        "Preferences were recovered from invalid contents and the original was backed up as clawd-prefs.json.bak. Agent events and approvals are paused for this launch. Review Settings, then restart Clawd.",
      detailKey: "doctorDetailPrefsRecovered",
      textHint: "Review Settings, then restart Clawd.",
      hintKey: "doctorHintPrefsRecovered",
    };
  }
  return {
    id: "prefs-readability",
    status: "pass",
    level: null,
    detail: "Preferences are readable and authoritative.",
    detailKey: "doctorDetailPrefsReadable",
  };
}

module.exports = { checkPrefsReadability };
