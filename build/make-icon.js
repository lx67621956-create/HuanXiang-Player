/**
 * make-icon.js — 纯 JS 生成 PNG 图标（无外部依赖）
 * 画一个「声波 + 播放」的抽象标志
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 256;
const OUT = process.argv[2] || path.join(__dirname, '..', 'build', 'icon.png');

// ── 简易 PNG 编码器 ─────────────────────────────────────────────────────
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePNG(w, h, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  // 每行前加 filter byte 0
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// ── 绘图 ────────────────────────────────────────────────────────────────
const px = Buffer.alloc(SIZE * SIZE * 4);

function set(x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const i = (y * SIZE + x) * 4;
  const sa = a / 255;
  px[i]     = Math.round(px[i]     * (1 - sa) + r * sa);
  px[i + 1] = Math.round(px[i + 1] * (1 - sa) + g * sa);
  px[i + 2] = Math.round(px[i + 2] * (1 - sa) + b * sa);
  px[i + 3] = Math.max(px[i + 3], a);
}

const CX = SIZE / 2, CY = SIZE / 2;
const R = SIZE / 2 - 6;

// 圆角背景 + 渐变
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const dx = x - CX, dy = y - CY;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist > R) continue;
    // 边缘抗锯齿
    const edge = Math.min(1, (R - dist) / 1.5);
    // 渐变：#1a2a4a（左上）→ #0d1520（右下）
    const t = (x / SIZE * 0.45 + y / SIZE * 0.55);
    const r = Math.round(26 - 13 * t);
    const g = Math.round(42 - 21 * t);
    const b = Math.round(74 - 42 * t);
    set(x, y, r, g, b, Math.round(255 * edge));
  }
}

// 声波竖条（5 根，中间高两边低）
const bars = [
  { x: -64, h: 34 },
  { x: -32, h: 62 },
  { x: 0,   h: 92 },
  { x: 32,  h: 62 },
  { x: 64,  h: 34 },
];
const BW = 16; // 条宽
for (const bar of bars) {
  const bx = Math.round(CX + bar.x - BW / 2);
  const half = bar.h / 2;
  const by0 = Math.round(CY - half);
  const by1 = Math.round(CY + half);
  for (let y = by0; y <= by1; y++) {
    for (let x = bx; x < bx + BW; x++) {
      // 圆角条
      const rr = BW / 2;
      const cxL = bx + rr, cxR = bx + BW - rr;
      let inside = true;
      if (x < cxL) {
        const d = Math.hypot(x - cxL, 0);
        if (d > rr) inside = false;
      }
      // 垂直圆角
      if (y < by0 + rr && (y - (by0 + rr)) ** 2 + Math.max(0, Math.abs(x - (bx + rr)) - (BW / 2 - rr)) ** 2 > rr * rr) {
        // 简化：不做复杂圆角
      }
      if (!inside) continue;
      // 渐变：顶部青 → 中部蓝
      const t = (y - by0) / Math.max(1, by1 - by0);
      const r = Math.round(77 + 40 * (1 - Math.abs(t - 0.5) * 2));
      const g = Math.round(141 + 80 * (1 - Math.abs(t - 0.5) * 2));
      const bb = Math.round(255);
      set(x, y, r, g, bb, 255);
    }
  }
}

// 中央播放三角（半透明白）
const triCX = CX, triCY = CY, triS = 26;
for (let y = -triS; y <= triS; y++) {
  const maxX = Math.round((1 - Math.abs(y) / triS) * triS * 0.9);
  for (let x = 0; x <= maxX; x++) {
    const alpha = 180;
    set(Math.round(triCX + x), Math.round(triCY + y), 255, 255, 255, alpha);
  }
}

const png = encodePNG(SIZE, SIZE, px);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, png);
console.log('ICON WRITTEN', OUT, png.length, 'bytes');
