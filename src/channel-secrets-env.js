"use strict";

const path = require("path");

function parseEnvText(text) {
  const out = {};
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

function writeEnvFileAtomic({
  fs,
  path: pathModule = path,
  filePath,
  text,
  platform = process.platform,
} = {}) {
  const dir = pathModule.dirname(filePath);
  const base = pathModule.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  const tmpPath = pathModule.join(dir, `.${base}.${suffix}.tmp`);
  let fd = null;
  try {
    if (typeof fs.openSync === "function" && typeof fs.closeSync === "function") {
      fd = fs.openSync(tmpPath, "wx", 0o600);
      fs.writeFileSync(fd, text, { encoding: "utf8" });
      fs.closeSync(fd);
      fd = null;
    } else {
      fs.writeFileSync(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    }
    if (platform !== "win32" && typeof fs.chmodSync === "function") {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {}
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd != null && typeof fs.closeSync === "function") {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (typeof fs.rmSync === "function") {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    } else if (typeof fs.unlinkSync === "function") {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
    throw err;
  }
  if (platform !== "win32" && typeof fs.chmodSync === "function") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {}
  }
}

function readEnvFileStatus({ fs, filePath } = {}) {
  let fileExists = false;
  let mtimeMs = 0;
  if (fs && filePath && typeof fs.existsSync === "function") {
    try {
      fileExists = fs.existsSync(filePath);
    } catch {
      fileExists = false;
    }
    if (fileExists && typeof fs.statSync === "function") {
      try {
        const stat = fs.statSync(filePath);
        mtimeMs = stat && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0;
      } catch {
        mtimeMs = 0;
      }
    }
  }
  return { fileExists, mtimeMs };
}

function maskSecret(value, { shortMask = "****", ellipsis = "......" } = {}) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  if (text.length < 10) return shortMask;
  return `${text.slice(0, 4)}${ellipsis}${text.slice(-4)}`;
}

module.exports = {
  parseEnvText,
  writeEnvFileAtomic,
  readEnvFileStatus,
  maskSecret,
};
