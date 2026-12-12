import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

// Render the two paths from apps/web/public/icon.svg on a dark rounded tile.
const ring = [[20,1],[37,10.5],[37,30],[30,34],[30,15],[20,9],[10,15],[10,25],[20,31],[25,28],[25,36],[20,39],[3,30],[3,10.5]];
const core = [[20,14],[25.5,17],[25.5,23],[20,26],[14.5,23],[14.5,17]];
const cyan = [71,225,252], blue = [115,133,255], violet = [152,98,255];
const ink = [11,14,23], light = [134,217,255], amber = [255,181,47];

function inside(path, x, y) {
  let hit = false;
  for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
    const [a, b] = path[i], [c, d] = path[j];
    if ((b > y) !== (d > y) && x < a + (c - a) * (y - b) / (d - b)) hit = !hit;
  }
  return hit;
}

function pixel(x, y, alert) {
  if (alert) {
    const distance = Math.hypot(x - 33, y - 32.5);
    if (distance < 7.2) return distance < 5.5 ? amber : ink;
  }
  if (Math.hypot(Math.max(0, Math.abs(x - 20) - 11), Math.max(0, Math.abs(y - 20) - 11)) > 9) return;
  x = (x - 20) / 0.85 + 20;
  y = (y - 20) / 0.85 + 20;
  if (inside(core, x, y)) return light;
  if (!inside(ring, x, y)) return ink;
  const t = ((x - 2) * 35 + (y - 1) * 38) / (35 ** 2 + 38 ** 2);
  const [a, b, mix] = t <= 0.55 ? [cyan, blue, t / 0.55] : [blue, violet, (t - 0.55) / 0.45];
  return a.map((v, i) => v + (b[i] - v) * mix);
}

function uint32(n) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}
function chunk(type, payload) {
  const body = Buffer.concat([Buffer.from(type), payload]);
  return Buffer.concat([uint32(payload.length), body, uint32(crc32(body))]);
}
function png(size, alert = false) {
  const stride = 1 + size * 4;
  const rows = Buffer.alloc(stride * size);
  const samples = size <= 48 ? 8 : 4;
  const step = 40 / (size * samples);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0];
      let count = 0;
      for (let v = 0; v < samples; v++) {
        for (let u = 0; u < samples; u++) {
          const rgb = pixel((x * samples + u + 0.5) * step, (y * samples + v + 0.5) * step, alert);
          if (!rgb) continue;
          count++;
          for (let c = 0; c < 3; c++) sum[c] += rgb[c];
        }
      }
      const offset = y * stride + 1 + 4 * x;
      if (count) for (let c = 0; c < 3; c++) rows[offset + c] = Math.round(sum[c] / count);
      rows[offset + 3] = Math.round(count * 255 / (samples * samples));
    }
  }
  const header = Buffer.concat([uint32(size), uint32(size), Buffer.from([8, 6, 0, 0, 0])]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const out = process.argv[2] ?? join(import.meta.dirname, '../assets');
mkdirSync(out, { recursive: true });
const sizes = [16, 32, 48, 256];
const images = sizes.map(size => png(size));
const directory = Buffer.alloc(6 + 16 * sizes.length);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
images.forEach((image, i) => {
  const entry = 6 + 16 * i;
  directory[entry] = directory[entry + 1] = sizes[i] % 256;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(image.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += image.length;
});
writeFileSync(join(out, 'icon.ico'), Buffer.concat([directory, ...images]));
writeFileSync(join(out, 'icon.png'), images[3]);
writeFileSync(join(out, 'tray.png'), images[1]);
writeFileSync(join(out, 'tray-alert.png'), png(32, true));
