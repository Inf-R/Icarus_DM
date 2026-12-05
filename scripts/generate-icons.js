'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Minimal CRC32 + PNG encoder (zero dependencies)
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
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
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function renderIcarusIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const bolt = [
    [12 / 24, 2.5 / 24],
    [5 / 24, 13.4 / 24],
    [11.2 / 24, 13.4 / 24],
    [9.6 / 24, 21.5 / 24],
    [19 / 24, 10.6 / 24],
    [12.8 / 24, 10.6 / 24],
  ];
  const r = size * 0.22;
  const samples = 4; // 4x4 supersampling for crisp anti-aliased edges

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0, accG = 0, accB = 0, accA = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;

          // Rounded square signed distance
          const qx = Math.abs(px - size / 2) - (size / 2 - r);
          const qy = Math.abs(py - size / 2) - (size / 2 - r);
          const dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
          if (dist > 0) continue;

          const u = px / size;
          const v = py / size;
          if (pointInPolygon(u, v, bolt)) {
            accR += 17;
            accG += 19;
            accB += 24;
            accA += 255;
          } else {
            // Warm Icarus Amber gradient (#fbbf24 -> #d97706)
            const t = (u + v) * 0.5;
            accR += 251 + (217 - 251) * t;
            accG += 191 + (119 - 191) * t;
            accB += 36 + (6 - 36) * t;
            accA += 255;
          }
        }
      }
      const total = samples * samples;
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(accR / (accA > 0 ? accA / 255 : 1));
      rgba[idx + 1] = Math.round(accG / (accA > 0 ? accA / 255 : 1));
      rgba[idx + 2] = Math.round(accB / (accA > 0 ? accA / 255 : 1));
      rgba[idx + 3] = Math.round(accA / total);
    }
  }
  return encodePng(size, size, rgba);
}

function buildIco(entries) {
  // ICO header: 6 bytes (reserved=0, type=1 icon, count=N)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirSize = entries.length * 16;
  let offset = 6 + dirSize;
  const dirEntries = [];
  const payloads = [];

  for (const { size, png } of entries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size; // 0 represents 256px in ICO spec
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // palette colors
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    payloads.push(png);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...payloads]);
}

const outDir = path.join(__dirname, '..', 'extension', 'icons');
const buildDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(buildDir, { recursive: true });

const generated = new Map();
for (const size of [16, 32, 48, 128, 256]) {
  generated.set(size, renderIcarusIcon(size));
}

for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(outDir, `icon${size}.png`), generated.get(size));
  console.log(`Generated extension/icons/icon${size}.png`);
}

fs.writeFileSync(path.join(buildDir, 'icon.png'), generated.get(256));
console.log('Generated build/icon.png (256x256)');

const icoBuf = buildIco([
  { size: 16, png: generated.get(16) },
  { size: 32, png: generated.get(32) },
  { size: 48, png: generated.get(48) },
  { size: 256, png: generated.get(256) },
]);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), icoBuf);
console.log('Generated build/icon.ico (16/32/48/256)');
