'use strict';

const zlib = require('node:zlib');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * 程序化生成 32x32 墨黑三色方印 PNG（Codex钴蓝 / Antigravity朱琥珀 / DeepSeek翡翠青），
 * 用于窗口图标与 Windows 系统托盘，无需外部图片资源依赖。
 */
function buildBrandPngBuffer(size = 32) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const setPixel = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const rowStart = y * (size * 4 + 1);
    const idx = rowStart + 1 + x * 4;
    raw[idx] = r;
    raw[idx + 1] = g;
    raw[idx + 2] = b;
    raw[idx + 3] = a;
  };

  // 1. 墨黑底板 (#12151e) + 1px 柔和边框 (#2b3347)
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0; // filter byte
    for (let x = 0; x < size; x += 1) {
      const isBorder = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      if (isBorder) {
        setPixel(x, y, 43, 51, 71, 255);
      } else {
        setPixel(x, y, 18, 21, 30, 255);
      }
    }
  }

  // 2. 底部一条细高亮银白基线 (#f3f1eb)
  const lineY = Math.round(size * 0.72);
  const padX = Math.round(size * 0.14);
  for (let x = padX; x < size - padX; x += 1) {
    setPixel(x, lineY, 243, 241, 235, 220);
    setPixel(x, lineY + 1, 243, 241, 235, 160);
  }

  // 3. 三助手高反差方印：Codex(#4c7bf4)、Antigravity(#f0732a)、DeepSeek(#17b8a3)
  const fillRect = (x0, y0, w, h, rgb) => {
    for (let dy = 0; dy < h; dy += 1) {
      for (let dx = 0; dx < w; dx += 1) {
        setPixel(x0 + dx, y0 + dy, rgb[0], rgb[1], rgb[2], 255);
      }
    }
  };

  const sq = Math.max(4, Math.round(size * 0.2));
  const gap = Math.max(2, Math.round(size * 0.08));
  const totalW = sq * 3 + gap * 2;
  const startX = Math.floor((size - totalW) / 2);
  const startY = Math.floor(size * 0.3);

  fillRect(startX, startY, sq, sq, [76, 123, 244]);
  fillRect(startX + sq + gap, startY, sq, sq, [240, 115, 42]);
  fillRect(startX + (sq + gap) * 2, startY, sq, sq, [23, 184, 163]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { buildBrandPngBuffer };
