"use strict";

const { inspectManagedOpencode } = require("../opencode-managed-inspector");

function dirExists(fsImpl, dirPath) {
  try {
    return fsImpl.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function fileExists(fsImpl, filePath) {
  try {
    return fsImpl.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readJson(fsImpl, filePath) {
  // Strip the UTF-8 BOM (U+FEFF). PowerShell `Set-Content -Encoding utf8`
  // and some Notepad saves prepend it; Node's JSON.parse refuses to parse
  // a leading BOM. Without this, a user who hand-edits hooks.json in those
  // tools makes the doctor pane silently flip to config-corrupt while
  // installers (which already strip BOM) keep working — the mismatch makes
  // the offered Fix button useless because clicking it doesn't reproduce
  // the parse error path.
  let raw = fsImpl.readFileSync(filePath, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  return JSON.parse(raw);
}

// JSONC-aware sibling of readJson for descriptors with configJsonc: true
// (mimocode's ~/.config/mimocode/mimocode.jsonc). Comments and trailing
// commas are LEGAL there — parsing with bare JSON.parse would flip a healthy
// config to "config-corrupt". Genuinely broken files still throw, keeping
// the config-corrupt path meaningful. jsonc-parser is lazy-required so the
// doctor pays for it only when a JSONC agent is actually inspected.
function readJsonc(fsImpl, filePath) {
  let raw = fsImpl.readFileSync(filePath, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  // eslint-disable-next-line global-require
  const { parse } = require("jsonc-parser");
  const errors = [];
  const tree = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length) {
    throw new Error(
      `invalid JSONC (${errors.length} parse error${errors.length === 1 ? "" : "s"})`
    );
  }
  return tree;
}

function readJsonIfPresent(fsImpl, filePath) {
  try {
    return JSON.parse(fsImpl.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function checkMergedJsoncConfig(descriptor, options, deps = {}) {
  const { makeDetail, checkOpencodeSettings } = deps;
  // #1026: managed members use the ownership/manifest/generation inspector.
  // MiMo (managedMaterialization:false) keeps the baseline path below.
  if (descriptor.managedMaterialization === true) {
    return inspectManagedOpencode(descriptor, options);
  }
  const existing = [];
  for (const candidate of descriptor.configCandidates) {
    if (!fileExists(options.fs, candidate)) continue;
    let tree;
    try {
      tree = readJsonc(options.fs, candidate);
    } catch (err) {
      return makeDetail(descriptor, "config-corrupt", {
        level: "warning",
        parentDirExists: true,
        configFileExists: true,
        configPath: candidate,
        detail: `${candidate}: ${err && err.message ? err.message : "config parse failed"}`,
      });
    }
    existing.push({ candidate, tree });
  }

  if (!existing.length) {
    return makeDetail(descriptor, descriptor.autoInstall ? "not-connected" : "manual-only", {
      level: descriptor.autoInstall ? "warning" : "info",
      parentDirExists: true,
      configFileExists: false,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} missing`,
    });
  }

  const owner = existing.find(
    (entry) =>
      entry.tree &&
      typeof entry.tree === "object" &&
      !Array.isArray(entry.tree) &&
      Object.hasOwn(entry.tree, "plugin")
  );
  const effective = owner || existing[0];
  // Point every downstream message at the file whose plugin array is live.
  return checkOpencodeSettings(
    { ...descriptor, configPath: effective.candidate },
    effective.tree,
    options
  );
}

function unescapeTomlDoubleQuotedValue(value) {
  return String(value || "")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function parseTomlScalarValue(raw) {
  const value = String(raw || "").trim();
  if (value.startsWith("'''")) {
    const end = value.indexOf("'''", 3);
    return end >= 0 ? value.slice(3, end) : null;
  }
  if (value.startsWith('"""')) {
    const end = value.indexOf('"""', 3);
    return end >= 0 ? unescapeTomlDoubleQuotedValue(value.slice(3, end)) : null;
  }
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1);
    return end >= 0 ? value.slice(1, end) : null;
  }
  if (value.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < value.length; i++) {
      const ch = value[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        return unescapeTomlDoubleQuotedValue(value.slice(1, i));
      }
    }
    return null;
  }
  const bare = value.replace(/\s+#.*$/, "").trim();
  return bare || null;
}

function tomlAssignmentValue(lines, key) {
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`);
  for (const line of lines) {
    const match = String(line || "").match(pattern);
    if (!match) continue;
    return parseTomlScalarValue(match[1]);
  }
  return null;
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function yamlIndent(line) {
  const match = String(line || "").match(/^ */);
  return match ? match[0].length : 0;
}

function unquoteYamlScalar(value) {
  const text = String(value || "").trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

function yamlScalarEquals(value, expected) {
  return unquoteYamlScalar(value) === expected;
}

function yamlInlineListContains(value, expected) {
  const text = String(value || "").trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  const inner = text.slice(1, -1).trim();
  if (!inner) return false;
  return inner
    .split(",")
    .map((entry) => entry.trim())
    .some((entry) => yamlScalarEquals(entry, expected));
}

function parseYamlPluginEnabled(text, pluginId) {
  if (typeof text !== "string" || typeof pluginId !== "string" || !pluginId) return null;
  const lines = text.split(/\r?\n/);
  let inPlugins = false;
  let pluginsIndent = -1;
  let currentKey = "";
  let sawEnabled = false;

  for (const rawLine of lines) {
    const withoutComment = stripYamlComment(rawLine);
    if (!withoutComment.trim()) continue;
    const indent = yamlIndent(withoutComment);
    const trimmed = withoutComment.trim();

    if (!inPlugins) {
      if (indent === 0 && /^plugins\s*:\s*$/.test(trimmed)) {
        inPlugins = true;
        pluginsIndent = indent;
      }
      continue;
    }

    if (indent <= pluginsIndent) break;

    const keyMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (keyMatch && indent === pluginsIndent + 2) {
      currentKey = keyMatch[1];
      if (currentKey !== "enabled") continue;

      sawEnabled = true;
      const rest = keyMatch[2].trim();
      const inlineList = yamlInlineListContains(rest, pluginId);
      if (inlineList === true) return true;
      if (inlineList === false || rest === "" || rest === "[]") continue;
      if (yamlScalarEquals(rest, pluginId)) return true;
      continue;
    }

    if (currentKey === "enabled" && trimmed.startsWith("-")) {
      const item = trimmed.slice(1).trim();
      if (yamlScalarEquals(item, pluginId)) return true;
    }
  }

  return sawEnabled ? false : null;
}

module.exports = {
  dirExists,
  fileExists,
  readJson,
  readJsonc,
  readJsonIfPresent,
  checkMergedJsoncConfig,
  unescapeTomlDoubleQuotedValue,
  parseTomlScalarValue,
  tomlAssignmentValue,
  stripYamlComment,
  yamlIndent,
  unquoteYamlScalar,
  yamlScalarEquals,
  yamlInlineListContains,
  parseYamlPluginEnabled,
};
