import { deflateSync } from 'node:zlib';
import { writeFile } from 'node:fs/promises';
import { backdropPatternTile, backdropTileRgba } from '@/lib/frames';
import type { BackdropColorId, BackdropPatternId, BackdropStyle } from '@/lib/types';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let k = 0; k < 8; k += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength, 0);
  const checksum = Buffer.alloc(4);
  const body = Buffer.concat([typeBytes, Buffer.from(data)]);
  checksum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, checksum]);
}

/** Builds a solid or patterned RGB PNG for the export background. */
export function buildBackdropPng(
  width: number,
  height: number,
  colorId: BackdropColorId,
  style: BackdropStyle,
  patternId: BackdropPatternId,
): Buffer {
  const tile = backdropPatternTile(Math.min(width, height));
  const tilePixels = backdropTileRgba(colorId, style, patternId, tile);
  const rowBytes = width * 3 + 1;
  const raw = Buffer.alloc(rowBytes * height);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0;
    const tileRowStart = (y % tile) * tile * 4;
    for (let x = 0; x < width; x += 1) {
      const tileOffset = tileRowStart + (x % tile) * 4;
      const offset = rowStart + 1 + x * 3;
      raw[offset] = tilePixels[tileOffset];
      raw[offset + 1] = tilePixels[tileOffset + 1];
      raw[offset + 2] = tilePixels[tileOffset + 2];
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

export async function writeBackdropPng(
  filePath: string,
  width: number,
  height: number,
  colorId: BackdropColorId,
  style: BackdropStyle,
  patternId: BackdropPatternId,
): Promise<void> {
  await writeFile(filePath, buildBackdropPng(width, height, colorId, style, patternId));
}
