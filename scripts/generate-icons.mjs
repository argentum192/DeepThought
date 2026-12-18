import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const STROKE_WIDTHS = {
  16: 0.95,
  32: 1.5,
  48: 2.25,
  128: 5.8,
};

const LAYERS = [
  {
    color: [100, 116, 139], // #64748b
    opacity: 0.78,
    segments: [
      [10, 3, 25, 3],
      [25, 3, 25, 18],
      [25, 18, 10, 18],
      [10, 18, 10, 3],
      [3, 10, 10, 3],
      [18, 10, 25, 3],
      [18, 25, 25, 18],
      [3, 25, 10, 18],
      [10, 3, 12, 9],
      [25, 3, 19, 9],
      [25, 18, 19, 16],
      [10, 18, 12, 16],
    ],
  },
  {
    color: [37, 99, 235], // #2563eb
    opacity: 1,
    segments: [
      [12, 9, 19, 9],
      [19, 9, 19, 16],
      [19, 16, 12, 16],
      [12, 16, 12, 9],
      [9, 12, 16, 12],
      [16, 12, 16, 19],
      [16, 19, 9, 19],
      [9, 19, 9, 12],
      [9, 12, 12, 9],
      [16, 12, 19, 9],
      [16, 19, 19, 16],
      [9, 19, 12, 16],
    ],
  },
  {
    color: [15, 23, 42], // #0f172a
    opacity: 1,
    segments: [
      [3, 10, 18, 10],
      [18, 10, 18, 25],
      [18, 25, 3, 25],
      [3, 25, 3, 10],
      [3, 10, 9, 12],
      [18, 10, 16, 12],
      [18, 25, 16, 19],
      [3, 25, 9, 19],
    ],
  },
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const nx = x1 + t * dx;
  const ny = y1 + t * dy;
  return Math.hypot(px - nx, py - ny);
}

export function renderTesseractPng(size) {
  const scale = size / 28;
  const halfWidth = (STROKE_WIDTHS[size] || Math.max(1.1, size * 0.045)) / 2;
  const aaWidth = 0.55;
  const ssaa = 4;
  const invSampleCount = 1 / (ssaa * ssaa);

  const scaledLayers = LAYERS.map((layer) => ({
    r: layer.color[0] / 255,
    g: layer.color[1] / 255,
    b: layer.color[2] / 255,
    opacity: layer.opacity,
    segments: layer.segments.map(([x1, y1, x2, y2]) => [
      x1 * scale,
      y1 * scale,
      x2 * scale,
      y2 * scale,
    ]),
  }));

  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < ssaa; sy++) {
        const py = y + (sy + 0.5) / ssaa;
        for (let sx = 0; sx < ssaa; sx++) {
          const px = x + (sx + 0.5) / ssaa;
          let pr = 0;
          let pg = 0;
          let pb = 0;
          let pa = 0;

          for (const layer of scaledLayers) {
            let minD = Infinity;
            for (const [x1, y1, x2, y2] of layer.segments) {
              const d = distToSegment(px, py, x1, y1, x2, y2);
              if (d < minD) minD = d;
            }
            const rawCov = (halfWidth + aaWidth * 0.5 - minD) / aaWidth;
            const cov = rawCov <= 0 ? 0 : rawCov >= 1 ? 1 : rawCov;
            if (cov <= 0) continue;

            const srcA = cov * layer.opacity;
            const invSrcA = 1 - srcA;
            pr = layer.r * srcA + pr * invSrcA;
            pg = layer.g * srcA + pg * invSrcA;
            pb = layer.b * srcA + pb * invSrcA;
            pa = srcA + pa * invSrcA;
          }

          accR += pr;
          accG += pg;
          accB += pb;
          accA += pa;
        }
      }

      const avgA = accA * invSampleCount;
      const offset = (y * size + x) * 4;
      if (avgA <= 0) {
        rgba[offset] = 0;
        rgba[offset + 1] = 0;
        rgba[offset + 2] = 0;
        rgba[offset + 3] = 0;
      } else {
        const avgR = (accR * invSampleCount) / avgA;
        const avgG = (accG * invSampleCount) / avgA;
        const avgB = (accB * invSampleCount) / avgA;
        rgba[offset] = Math.max(0, Math.min(255, Math.round(avgR * 255)));
        rgba[offset + 1] = Math.max(0, Math.min(255, Math.round(avgG * 255)));
        rgba[offset + 2] = Math.max(0, Math.min(255, Math.round(avgB * 255)));
        rgba[offset + 3] = Math.max(0, Math.min(255, Math.round(avgA * 255)));
      }
    }
  }

  return encodePng(size, size, rgba);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const outDir = path.join(root, 'src', 'assets', 'icons');
  await mkdir(outDir, { recursive: true });
  for (const size of SIZES) {
    const outPath = path.join(outDir, `icon-${size}.png`);
    const png = renderTesseractPng(size);
    await writeFile(outPath, png);
    console.log(`Generated icon-${size}.png (${png.length} bytes)`);
  }
}
