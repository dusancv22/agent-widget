// Draws the tray icon (a small box character on a blueprint-blue tile) and writes it as a
// PNG, using only Node's built-in zlib. Run with `npm run icons`. The result is committed,
// so this only needs running again when the icon design changes.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PANEL = [19, 38, 64];
const LINE = [11, 27, 46];
const BODY = [124, 196, 255];
const LIGHT = [176, 220, 255];

/** Builds a square RGBA image by asking `paint` for the colour of each pixel in 0..1 space. */
function render(size, paint) {
  const samples = 4; // 4x4 supersampling for smooth edges
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const colour = paint((x + (sx + 0.5) / samples) / size, (y + (sy + 0.5) / samples) / size);
          if (colour) {
            r += colour[0];
            g += colour[1];
            b += colour[2];
            a += 255;
          }
        }
      }
      const n = samples * samples;
      const covered = a / 255;
      const i = (y * size + x) * 4;
      data[i] = covered ? Math.round(r / covered) : 0;
      data[i + 1] = covered ? Math.round(g / covered) : 0;
      data[i + 2] = covered ? Math.round(b / covered) : 0;
      data[i + 3] = Math.round(a / n);
    }
  }
  return data;
}

const inRect = (x, y, x0, y0, x1, y1) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
const inCircle = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2;

/** Rounded square tile with a box character: front face, lighter top face, two eyes. */
function paint(x, y) {
  const radius = 0.2;
  const cx = Math.min(Math.max(x, radius), 1 - radius);
  const cy = Math.min(Math.max(y, radius), 1 - radius);
  if ((x - cx) ** 2 + (y - cy) ** 2 > radius ** 2) return null;

  if (inCircle(x, y, 0.4, 0.62, 0.055) || inCircle(x, y, 0.62, 0.62, 0.055)) return LINE;
  // top face: a parallelogram leaning right
  if (y >= 0.2 && y <= 0.36) {
    const shift = ((0.36 - y) / 0.16) * 0.12;
    if (x >= 0.22 + shift && x <= 0.78 + shift) return LIGHT;
  }
  if (inRect(x, y, 0.22, 0.36, 0.78, 0.84)) return BODY;
  return PANEL;
}

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, body) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

function png(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
for (const [name, size] of [['tray.png', 32], ['icon.png', 256]]) {
  fs.writeFileSync(path.join(root, 'assets', name), png(size, render(size, paint)));
  console.log(`wrote assets/${name} (${size}x${size})`);
}
