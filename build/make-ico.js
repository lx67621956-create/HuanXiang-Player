/**
 * make-ico.js — 把 PNG 打包成 ICO（PNG-in-ICO，Vista+ 原生支持）
 * 也生成多尺寸：16/32/48/256
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// ── 复用 PNG 编码 ───────────────────────────────────────────────────────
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
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePNG(w, h, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ── 绘制（可缩放）──────────────────────────────────────────────────────
function drawIcon(size) {
  const px = Buffer.alloc(size * size * 4);
  const S = size;
  const CX = S / 2, CY = S / 2, R = S / 2 - Math.max(1, S * 0.023);

  const set = (x, y, r, g, b, a = 255) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= S || y >= S) return;
    const i = (y * S + x) * 4;
    const sa = a / 255;
    px[i] = Math.round(px[i] * (1 - sa) + r * sa);
    px[i + 1] = Math.round(px[i + 1] * (1 - sa) + g * sa);
    px[i + 2] = Math.round(px[i + 2] * (1 - sa) + b * sa);
    px[i + 3] = Math.max(px[i + 3], a);
  };

  // 圆背景
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const d = Math.hypot(x - CX, y - CY);
      if (d > R) continue;
      const edge = Math.min(1, (R - d) / Math.max(0.6, S / 170));
      const t = x / S * 0.45 + y / S * 0.55;
      set(x, y, Math.round(26 - 13 * t), Math.round(42 - 21 * t),
          Math.round(74 - 42 * t), Math.round(255 * edge));
    }
  }

  // 声波条
  const unit = S / 256;
  const bars = [
    { x: -64, h: 34 }, { x: -32, h: 62 }, { x: 0, h: 92 },
    { x: 32, h: 62 },  { x: 64, h: 34 },
  ];
  const BW = 16 * unit;
  for (const bar of bars) {
    const bx = CX + bar.x * unit - BW / 2;
    const half = (bar.h * unit) / 2;
    const y0 = CY - half, y1 = CY + half;
    for (let y = Math.floor(y0); y <= Math.ceil(y1); y++) {
      for (let x = Math.floor(bx); x < Math.ceil(bx + BW); x++) {
        // 圆角：四角外扩
        const rr = BW / 2;
        const lx = Math.max(bx + rr - x, x - (bx + BW - rr), 0);
        const ly = Math.max(y0 + rr - y, y - (y1 - rr), 0);
        if (lx * lx + ly * ly > rr * rr) continue;
        const t = (y - y0) / Math.max(1, y1 - y0);
        const k = 1 - Math.abs(t - 0.5) * 2;
        set(x, y, Math.round(77 + 40 * k), Math.round(141 + 80 * k), 255, 255);
      }
    }
  }

  // 播放三角
  const triS = 26 * unit;
  for (let y = -triS; y <= triS; y++) {
    const maxX = (1 - Math.abs(y) / triS) * triS * 0.9;
    for (let x = 0; x <= maxX; x++) {
      set(CX + x, CY + y, 255, 255, 255, 175);
    }
  }
  return px;
}

// ── 组装 ICO ────────────────────────────────────────────────────────────
const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = sizes.map(s => ({ s, buf: encodePNG(s, s, drawIcon(s)) }));

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);        // reserved
header.writeUInt16LE(1, 2);        // type = icon
header.writeUInt16LE(pngs.length, 4); // count

const dirSize = 16;
let offset = header.length + dirSize * pngs.length;
const entries = [];
for (const { s, buf } of pngs) {
  const e = Buffer.alloc(16);
  e[0] = s >= 256 ? 0 : s;         // width
  e[1] = s >= 256 ? 0 : s;         // height
  e[2] = 0; e[3] = 0;              // colors, reserved
  e.writeUInt16LE(1, 4);           // planes
  e.writeUInt16LE(32, 6);          // bitcount
  e.writeUInt32LE(buf.length, 8);  // bytes
  e.writeUInt32LE(offset, 12);     // offset
  entries.push(e);
  offset += buf.length;
}

const ico = Buffer.concat([header, ...entries, ...pngs.map(p => p.buf)]);
const OUT = process.argv[2] || path.join(__dirname, 'icon.ico');
fs.writeFileSync(OUT, ico);
console.log('ICO WRITTEN', OUT, ico.length, 'bytes, sizes:', sizes.join('/'));
