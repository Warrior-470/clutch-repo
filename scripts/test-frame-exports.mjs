/**
 * Fast regression tests for aspect-ratio export planning and backdrops.
 *
 * Run: npm test
 *
 * These tests use the shared export plan, the Node backdrop PNG builder, and
 * the browser backdrop painter. They do not start a server, browser, or FFmpeg.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import {
  BACKDROP_COLORS,
  BACKDROP_PATTERN_IDS,
  backdropPatternTile,
  backdropTileRgba,
  planFrameExport,
  resolveFrameSettings,
} from '../lib/frames.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveSource(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// Let Node load project TypeScript files with "@/..." and extensionless imports.
registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = null;
    if (specifier.startsWith('@/')) {
      target = resolveSource(path.join(root, specifier.slice(2)));
    } else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      target = resolveSource(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    }
    if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { buildBackdropPng } = await import('../lib/server/backdrop.ts');
const { drawBackdrop } = await import('../lib/client/browser-media.ts');

const EXPECTED_SIZES = {
  '9:16': [1080, 1920],
  '4:5': [1080, 1350],
  '1:1': [1080, 1080],
  '16:9': [1920, 1080],
};

const PATTERN_BY_RATIO = {
  '9:16': 'stripes',
  '4:5': 'dots',
  '1:1': 'grid',
  '16:9': 'checker',
};

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

/** Reads the simple RGB PNGs made by buildBackdropPng (filter 0 on every row). */
function decodePng(buffer) {
  assert.deepEqual([...buffer.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  let width = 0;
  let height = 0;
  const chunks = [];
  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'PNG bit depth');
      assert.equal(data[9], 2, 'PNG RGB color type');
    } else if (type === 'IDAT') {
      chunks.push(data);
    }
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const rowBytes = width * 3 + 1;
  assert.equal(raw.length, rowBytes * height, 'PNG pixel data length');
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    assert.equal(raw[rowStart], 0, `PNG row ${y} filter`);
    pixels.set(raw.subarray(rowStart + 1, rowStart + rowBytes), y * width * 3);
  }
  return { width, height, pixels };
}

function pixelAt(png, x, y) {
  const offset = (y * png.width + x) * 3;
  return [png.pixels[offset], png.pixels[offset + 1], png.pixels[offset + 2]];
}

function assertSolid(pixels, stride, expected, label) {
  for (let offset = 0; offset < pixels.length; offset += stride) {
    if (
      pixels[offset] !== expected[0] ||
      pixels[offset + 1] !== expected[1] ||
      pixels[offset + 2] !== expected[2]
    ) {
      assert.fail(
        `${label}: pixel ${offset / stride} is ` +
          `[${pixels[offset]}, ${pixels[offset + 1]}, ${pixels[offset + 2]}], ` +
          `expected [${expected.join(', ')}]`,
      );
    }
  }
}

test('export plan gives every ratio its size and backdrop mode', () => {
  for (const [ratio, [width, height]] of Object.entries(EXPECTED_SIZES)) {
    for (const style of ['blur', 'color', 'pattern']) {
      const plan = planFrameExport({
        aspectRatio: ratio,
        layout: 'fit',
        backdrop: style,
        backdropColor: 'coral',
        backdropPattern: 'dots',
      });
      assert.deepEqual(
        [plan.width, plan.height, plan.backdropMode],
        [width, height, style],
        `${ratio} ${style}`,
      );
    }
    const crop = planFrameExport({ aspectRatio: ratio, layout: 'crop', backdrop: 'pattern' });
    const cropAllowed = ratio === '9:16' || ratio === '16:9';
    assert.equal(crop.layout, cropAllowed ? 'crop' : 'fit', `${ratio} crop layout`);
    assert.equal(
      crop.backdropMode,
      cropAllowed ? 'none' : 'pattern',
      `${ratio} crop backdrop`,
    );
  }
});

test('4:5 and 1:1 always fit, and 16:9 defaults to fit with a crop choice', () => {
  for (const aspectRatio of ['4:5', '1:1']) {
    for (const layout of [undefined, 'crop', 'fit']) {
      assert.equal(
        resolveFrameSettings({ aspectRatio, layout }).layout,
        'fit',
        `${aspectRatio} ${layout ?? 'missing'} layout`,
      );
    }
  }
  assert.equal(resolveFrameSettings({ aspectRatio: '16:9' }).layout, 'fit');
  assert.equal(resolveFrameSettings({ aspectRatio: '16:9', layout: 'fit' }).layout, 'fit');
  assert.equal(resolveFrameSettings({ aspectRatio: '16:9', layout: 'crop' }).layout, 'crop');
  assert.equal(resolveFrameSettings({ aspectRatio: '9:16' }).layout, 'crop');
  assert.equal(resolveFrameSettings({ aspectRatio: '9:16', layout: 'fit' }).layout, 'fit');
});

test('Color backdrop is solid and ignores the pattern selection', () => {
  for (const [colorId, color] of Object.entries(BACKDROP_COLORS)) {
    const base = hexToRgb(color.base);
    for (const patternId of BACKDROP_PATTERN_IDS) {
      assertSolid(
        backdropTileRgba(colorId, 'color', patternId, 24),
        4,
        base,
        `${colorId} color tile with ${patternId}`,
      );
    }
  }

  const base = hexToRgb(BACKDROP_COLORS.coral.base);
  for (const [ratio, [width, height]] of Object.entries(EXPECTED_SIZES)) {
    const png = decodePng(buildBackdropPng(width, height, 'coral', 'color', 'dots'));
    assert.deepEqual([png.width, png.height], [width, height], `${ratio} color PNG size`);
    assertSolid(png.pixels, 3, base, `${ratio} color PNG`);
  }
});

test('each pattern draws accent marks on its base color', () => {
  const colorId = 'coral';
  const base = hexToRgb(BACKDROP_COLORS[colorId].base);
  const accent = hexToRgb(BACKDROP_COLORS[colorId].accent);
  const tile = 24;
  const expectations = {
    stripes: { accent: [[0, 5], [8, 5]], base: [[9, 5]] },
    dots: { accent: [[12, 12]], base: [[0, 0]] },
    grid: { accent: [[0, 5], [5, 0]], base: [[1, 5]] },
    checker: { accent: [[0, 0], [12, 12]], base: [[12, 0], [0, 12]] },
  };

  for (const [patternId, checks] of Object.entries(expectations)) {
    const pixels = backdropTileRgba(colorId, 'pattern', patternId, tile);
    const at = (x, y) => {
      const offset = (y * tile + x) * 4;
      return [pixels[offset], pixels[offset + 1], pixels[offset + 2]];
    };
    for (const [x, y] of checks.accent) {
      assert.deepEqual(at(x, y), accent, `${patternId} accent at (${x}, ${y})`);
    }
    for (const [x, y] of checks.base) {
      assert.deepEqual(at(x, y), base, `${patternId} base at (${x}, ${y})`);
    }
  }
});

test('pattern PNG backgrounds tile the shared pattern at every export size', () => {
  for (const [ratio, patternId] of Object.entries(PATTERN_BY_RATIO)) {
    const [width, height] = EXPECTED_SIZES[ratio];
    const png = decodePng(buildBackdropPng(width, height, 'coral', 'pattern', patternId));
    assert.deepEqual([png.width, png.height], [width, height], `${ratio} ${patternId} PNG size`);
    const pngTile = backdropPatternTile(Math.min(width, height));
    const tilePixels = backdropTileRgba('coral', 'pattern', patternId, pngTile);
    const base = hexToRgb(BACKDROP_COLORS.coral.base);
    const accent = hexToRgb(BACKDROP_COLORS.coral.accent);
    let accentSamples = 0;
    let baseSamples = 0;
    for (let y = 0; y < height; y += 17) {
      for (let x = 0; x < width; x += 17) {
        const tileOffset = ((y % pngTile) * pngTile + (x % pngTile)) * 4;
        const expected = [
          tilePixels[tileOffset],
          tilePixels[tileOffset + 1],
          tilePixels[tileOffset + 2],
        ];
        const actual = pixelAt(png, x, y);
        assert.deepEqual(actual, expected, `${ratio} ${patternId} pixel at (${x}, ${y})`);
        if (actual.every((value, index) => value === accent[index])) accentSamples += 1;
        if (actual.every((value, index) => value === base[index])) baseSamples += 1;
      }
    }
    assert.ok(accentSamples > 0, `${ratio} ${patternId} should draw accent pixels`);
    assert.ok(baseSamples > 0, `${ratio} ${patternId} should keep base pixels`);
  }
});

test('browser backdrop painter fills Color solid and repeats Pattern', () => {
  const fills = [];
  let canvasesCreated = 0;
  let tileImage = null;
  let patternCall = null;
  const patternObject = { kind: 'pattern' };
  const tileCanvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        createImageData(w, h) {
          return { data: new Uint8ClampedArray(w * h * 4) };
        },
        putImageData(image) {
          tileImage = image;
        },
      };
    },
  };
  const ctx = {
    fillStyle: '',
    fillRect(x, y, w, h) {
      fills.push({ style: this.fillStyle, x, y, w, h });
    },
    createPattern(canvas, repeat) {
      patternCall = { canvas, repeat };
      return patternObject;
    },
  };
  const createCanvas = () => {
    canvasesCreated += 1;
    return tileCanvas;
  };

  const colorPlan = planFrameExport({
    aspectRatio: '16:9',
    layout: 'fit',
    backdrop: 'color',
    backdropColor: 'coral',
    backdropPattern: 'dots',
  });
  drawBackdrop(
    ctx,
    colorPlan.width,
    colorPlan.height,
    colorPlan.backdrop,
    colorPlan.backdropColor,
    colorPlan.backdropPattern,
    createCanvas,
  );
  assert.deepEqual(fills, [
    { style: BACKDROP_COLORS.coral.base, x: 0, y: 0, w: 1920, h: 1080 },
  ]);
  assert.equal(canvasesCreated, 0);
  assert.equal(patternCall, null);
  fills.length = 0;

  const patternPlan = planFrameExport({
    aspectRatio: '4:5',
    layout: 'fit',
    backdrop: 'pattern',
    backdropColor: 'coral',
    backdropPattern: 'dots',
  });
  drawBackdrop(
    ctx,
    patternPlan.width,
    patternPlan.height,
    patternPlan.backdrop,
    patternPlan.backdropColor,
    patternPlan.backdropPattern,
    createCanvas,
  );
  assert.equal(canvasesCreated, 1);
  assert.deepEqual([tileCanvas.width, tileCanvas.height], [90, 90]);
  assert.deepEqual(patternCall, { canvas: tileCanvas, repeat: 'repeat' });
  assert.equal(fills.length, 2);
  assert.equal(fills[0].style, BACKDROP_COLORS.coral.base);
  assert.equal(fills[1].style, patternObject);
  assert.deepEqual([fills[1].w, fills[1].h], [1080, 1350]);
  assert.deepEqual(tileImage.data, backdropTileRgba('coral', 'pattern', 'dots', 90));
});

test('export plan keeps legacy blur and explicit backdrop choices', () => {
  assert.deepEqual(planFrameExport({ layout: 'blur' }), {
    aspectRatio: '9:16',
    layout: 'fit',
    backdrop: 'blur',
    backdropColor: 'navy',
    backdropPattern: 'stripes',
    width: 1080,
    height: 1920,
    scale: 1,
    captionBottomPct: 22.4,
    backdropMode: 'blur',
  });
});
