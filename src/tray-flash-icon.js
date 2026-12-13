// Tray flash icons (#722).
//
// The completion flash blinks the menu bar / taskbar icon between the normal
// icon and a completion mark. macOS uses two natural 18pt Template pairs
// (18×18 plus @2x siblings), so both frames inherit system contrast and occupy
// an identical menu-bar slot. Windows/Linux retain the existing 32px orange
// completion dot.
//
// Windows / Linux trays work in raw pixels and both assets are normalised to
// 32×32 there.

const zlib = require("node:zlib");

const TRAY_PIXEL_SIZE = 32; // Windows / Linux trays work in pixels

const DIGIT_FONT_5X7 = Object.freeze({
  "1": [
    "00100",
    "01100",
    "00100",
    "00100",
    "00100",
    "00100",
    "01110",
  ],
  "2": [
    "01110",
    "10001",
    "00001",
    "00110",
    "01000",
    "10000",
    "11111",
  ],
  "3": [
    "11110",
    "00001",
    "00001",
    "01110",
    "00001",
    "00001",
    "11110",
  ],
  "4": [
    "00010",
    "00110",
    "01010",
    "10010",
    "11111",
    "00010",
    "00010",
  ],
  "5": [
    "11111",
    "10000",
    "11110",
    "00001",
    "00001",
    "10001",
    "01110",
  ],
  "6": [
    "01110",
    "10000",
    "10000",
    "11110",
    "10001",
    "10001",
    "01110",
  ],
  "7": [
    "11111",
    "00001",
    "00010",
    "00100",
    "01000",
    "01000",
    "01000",
  ],
  "8": [
    "01110",
    "10001",
    "10001",
    "01110",
    "10001",
    "10001",
    "01110",
  ],
  "9": [
    "01110",
    "10001",
    "10001",
    "01111",
    "00001",
    "00001",
    "01110",
  ],
  "+": [
    "00000",
    "00100",
    "00100",
    "11111",
    "00100",
    "00100",
    "00000",
  ],
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const payload = Buffer.concat([typeBuffer, data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  payload.copy(out, 4);
  out.writeUInt32BE(crc32(payload), 8 + data.length);
  return out;
}

function encodeRgbaPng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function formatWaitingCounterLabel(count) {
  const n = Math.floor(Number(count));
  if (!Number.isFinite(n) || n <= 0) return "";
  return n > 9 ? "9+" : String(n);
}

function setPixel(rgba, size, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const offset = (y * size + x) * 4;
  rgba[offset] = r;
  rgba[offset + 1] = g;
  rgba[offset + 2] = b;
  rgba[offset + 3] = a;
}

function renderWaitingIconRgba(count, size = TRAY_PIXEL_SIZE) {
  const label = formatWaitingCounterLabel(count);
  if (!label) return null;
  const rgba = Buffer.alloc(size * size * 4);
  const pad = 1;
  const radius = Math.max(2, Math.round(size * 0.22));
  const minX = pad;
  const maxX = size - 1 - pad;
  const minY = pad;
  const maxY = size - 1 - pad;

  const insideRoundedRect = (x, y, inset = 0) => {
    const lx = minX + inset;
    const rx = maxX - inset;
    const ty = minY + inset;
    const by = maxY - inset;
    if (x < lx || x > rx || y < ty || y > by) return false;
    const r = Math.max(1, radius - inset);
    const cx = x < lx + r ? lx + r : (x > rx - r ? rx - r : x);
    const cy = y < ty + r ? ty + r : (y > by - r ? by - r : y);
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!insideRoundedRect(x, y, 0)) continue;
      if (insideRoundedRect(x, y, 1)) {
        // Warm Clawd orange fill
        setPixel(rgba, size, x, y, 230, 100, 36, 255);
      } else {
        // Subtle darker orange border
        setPixel(rgba, size, x, y, 178, 70, 18, 255);
      }
    }
  }

  const chars = Array.from(label).map((ch) => DIGIT_FONT_5X7[ch]).filter(Boolean);
  if (!chars.length) return rgba;
  const scale = chars.length === 1 ? Math.max(1, Math.floor(size / 10)) : Math.max(1, Math.floor(size / 14));
  const glyphWidth = 5 * scale;
  const glyphHeight = 7 * scale;
  const gap = chars.length > 1 ? Math.max(1, scale) : 0;
  const totalWidth = chars.length * glyphWidth + (chars.length - 1) * gap;
  const startX = Math.floor((size - totalWidth) / 2);
  const startY = Math.floor((size - glyphHeight) / 2);

  chars.forEach((bitmap, charIndex) => {
    const ox = startX + charIndex * (glyphWidth + gap);
    for (let row = 0; row < 7; row += 1) {
      for (let col = 0; col < 5; col += 1) {
        if (bitmap[row][col] !== "1") continue;
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            setPixel(rgba, size, ox + col * scale + dx, startY + row * scale + dy, 255, 255, 255, 255);
          }
        }
      }
    }
  });

  return rgba;
}

function loadTrayNormalIcon({ nativeImage, platform, templatePath, iconPath }) {
  if (platform === "darwin") {
    const icon = nativeImage.createFromPath(templatePath);
    icon.setTemplateImage(true);
    return icon;
  }
  return nativeImage
    .createFromPath(iconPath)
    .resize({ width: TRAY_PIXEL_SIZE, height: TRAY_PIXEL_SIZE });
}

function loadTrayFlashIcon({ nativeImage, platform, flashPath, flashTemplatePath, fileExists }) {
  const sourcePath = platform === "darwin" ? flashTemplatePath : flashPath;
  if (!sourcePath || !fileExists(sourcePath)) return null;

  const src = nativeImage.createFromPath(sourcePath);
  if (!src || src.isEmpty()) return null;

  if (platform === "darwin") {
    src.setTemplateImage(true);
    return src;
  }
  return src.resize({ width: TRAY_PIXEL_SIZE, height: TRAY_PIXEL_SIZE });
}

function createTrayWaitingIcon({ nativeImage, platform, count, templatePath, iconPath }) {
  if (!nativeImage) return null;
  const label = formatWaitingCounterLabel(count);
  if (!label) return null;
  if (platform === "darwin") {
    // macOS Template images are monochrome; the numeric counter is shown via
    // tray.setTitle(label) next to the template icon.
    if (!templatePath || typeof nativeImage.createFromPath !== "function") return null;
    const icon = nativeImage.createFromPath(templatePath);
    if (!icon || (typeof icon.isEmpty === "function" && icon.isEmpty())) return null;
    if (typeof icon.setTemplateImage === "function") icon.setTemplateImage(true);
    return icon;
  }
  const rgba = renderWaitingIconRgba(count, TRAY_PIXEL_SIZE);
  if (!rgba) return null;
  if (typeof nativeImage.createFromBuffer === "function") {
    const png = encodeRgbaPng(TRAY_PIXEL_SIZE, TRAY_PIXEL_SIZE, rgba);
    const icon = nativeImage.createFromBuffer(png);
    if (icon && (typeof icon.isEmpty !== "function" || !icon.isEmpty())) {
      return icon;
    }
  }
  if (iconPath && typeof nativeImage.createFromPath === "function") {
    return loadTrayNormalIcon({ nativeImage, platform, templatePath, iconPath });
  }
  return null;
}

module.exports = {
  loadTrayNormalIcon,
  loadTrayFlashIcon,
  createTrayWaitingIcon,
  formatWaitingCounterLabel,
  renderWaitingIconRgba,
  encodeRgbaPng,
  TRAY_PIXEL_SIZE,
};
