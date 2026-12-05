// Renders Hark's icon (a ring on near-black) as PNG and SVG. No image dependencies: a tiny PNG encoder.
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function png(size, pixel) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x += 1) {
      const [r, g, b, a] = pixel(x + 0.5, y + 0.5);
      const i = y * (size * 4 + 1) + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const BG = [10, 10, 10];
const FROM = [125, 211, 252]; // sky-300
const TO = [52, 107, 241]; // T3 dark primary
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const clamp = (v) => Math.max(0, Math.min(1, v));

/**
 * scale: ring size relative to the canvas (smaller for maskable icons' safe zone).
 * inset: the rounded square's size relative to the canvas (macOS app icons leave a margin).
 */
function render(size, { scale = 1, rounded = false, transparent = false, inset = 1 } = {}) {
  const c = size / 2;
  const ring = size * 0.29 * scale * inset;
  const width = size * 0.075 * scale * inset;
  const dot = size * 0.085 * scale * inset;
  const half = (size * inset) / 2;
  const corner = size * inset * 0.225;
  return png(size, (x, y) => {
    const dx = x - c;
    const dy = y - c;
    const d = Math.hypot(dx, dy);
    // Background coverage (rounded square for previews; full square otherwise).
    let bg = 1;
    if (rounded) {
      const qx = Math.max(Math.abs(dx) - (half - corner), 0);
      const qy = Math.max(Math.abs(dy) - (half - corner), 0);
      bg = clamp(corner - Math.hypot(qx, qy) + 0.5);
    }
    if (transparent) bg = 0;
    const angle = (Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI);
    const t = 0.5 - 0.5 * Math.cos(angle * 2 * Math.PI);
    const ringCover = clamp(width / 2 - Math.abs(d - ring) + 0.5);
    const dotCover = clamp(dot - d + 0.5);
    const glow = Math.exp(-(((d - ring) / (size * 0.11 * scale)) ** 2)) * 0.22;
    let color = BG.map((v) => v * bg);
    let alpha = bg;
    const accent = mix(FROM, TO, t);
    color = mix(color, accent, clamp(glow));
    alpha = Math.max(alpha, clamp(glow) * (transparent ? 1 : 0));
    color = mix(color, accent, ringCover);
    alpha = Math.max(alpha, ringCover);
    color = mix(color, [245, 245, 245], dotCover);
    alpha = Math.max(alpha, dotCover);
    return [...color.map(Math.round), Math.round(alpha * 255)];
  });
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7dd3fc"/><stop offset="1" stop-color="#346bf1"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="#0a0a0a"/><circle cx="32" cy="32" r="18.5" fill="none" stroke="url(#g)" stroke-width="4.8"/><circle cx="32" cy="32" r="5.4" fill="#f5f5f5"/></svg>\n`;

const web = new URL("../public/", import.meta.url);
mkdirSync(web, { recursive: true });
writeFileSync(new URL("icon.svg", web), svg);
writeFileSync(new URL("icon-192.png", web), render(192, { rounded: true }));
writeFileSync(new URL("icon-512.png", web), render(512, { rounded: true }));
writeFileSync(new URL("icon-maskable-512.png", web), render(512, { scale: 0.8 }));
writeFileSync(new URL("apple-touch-icon.png", web), render(180));

const mobile = new URL("../../mobile/assets/", import.meta.url);
mkdirSync(mobile, { recursive: true });
writeFileSync(new URL("icon.png", mobile), render(1024));
writeFileSync(
  new URL("adaptive-icon.png", mobile),
  render(1024, { scale: 0.62, transparent: true }),
);
writeFileSync(new URL("splash-icon.png", mobile), render(512, { scale: 1, transparent: true }));
// The desktop app: app icons (electron-builder makes .icns and .ico from them) and tray glyphs.
const desktop = new URL("../../desktop/build/", import.meta.url);
mkdirSync(new URL("tray/", desktop), { recursive: true });
// macOS expects the artwork on a rounded square of 824 px inside 1024, with a transparent margin.
writeFileSync(new URL("icon-mac.png", desktop), render(1024, { rounded: true, inset: 824 / 1024 }));
writeFileSync(new URL("icon-win.png", desktop), render(256));

/** Tray glyphs from the logo's ring: ring with dot (idle), filled disc (call), ring with a slash (muted). */
function glyph(size, kind, colors) {
  const c = size / 2;
  const ring = size * 0.34;
  const width = size * 0.12;
  const dot = size * 0.14;
  const disc = size * 0.42;
  return png(size, (x, y) => {
    const dx = x - c;
    const dy = y - c;
    const d = Math.hypot(dx, dy);
    if (kind === "call") {
      const cover = clamp(disc - d + 0.5);
      return [...colors.call, Math.round(cover * 255)];
    }
    const ringCover = clamp(width / 2 - Math.abs(d - ring) + 0.5);
    let color = colors.ring;
    let cover = ringCover;
    if (kind === "idle") {
      const dotCover = clamp(dot - d + 0.5);
      if (dotCover > cover) color = colors.dot;
      cover = Math.max(cover, dotCover);
    } else {
      // A slash from top-left to bottom-right, the width of the ring.
      const along = (dx + dy) / Math.SQRT2;
      const across = Math.abs(dx - dy) / Math.SQRT2;
      const slash =
        clamp(width / 2 - across + 0.5) * clamp(ring + width / 2 - Math.abs(along) + 0.5);
      if (slash > cover) color = colors.slash;
      cover = Math.max(cover, slash);
    }
    return [...color, Math.round(cover * 255)];
  });
}
const template = { ring: [0, 0, 0], dot: [0, 0, 0], call: [0, 0, 0], slash: [0, 0, 0] };
const colour = {
  ring: [96, 165, 250],
  dot: [245, 245, 245],
  call: [52, 211, 153],
  slash: [248, 113, 113],
};
for (const kind of ["idle", "call", "muted"]) {
  const name = kind[0].toUpperCase() + kind.slice(1);
  // macOS: template images (black with alpha) at 16 pt, drawn by the system for light and dark.
  writeFileSync(new URL(`tray/tray${name}Template.png`, desktop), glyph(16, kind, template));
  writeFileSync(new URL(`tray/tray${name}Template@2x.png`, desktop), glyph(32, kind, template));
  // Windows: the same three in colour, 16 and 32 px.
  writeFileSync(new URL(`tray/tray-${kind}.png`, desktop), glyph(16, kind, colour));
  writeFileSync(new URL(`tray/tray-${kind}@2x.png`, desktop), glyph(32, kind, colour));
}
console.log("icons written");
