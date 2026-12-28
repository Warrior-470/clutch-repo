/**
 * Regression tests for the hosted VOD size cap and video stream choice.
 *
 * Run: npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveSource(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = null;
    if (specifier.startsWith('@/')) target = resolveSource(path.join(root, specifier.slice(2)));
    else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      target = resolveSource(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    }
    if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const {
  MAX_BROWSER_UPLOAD_MB,
  MAX_HOSTED_VOD_BYTES,
  MAX_HOSTED_VOD_MB,
} = await import('../lib/upload.ts');
const { normalizeVodRange, parseVodVariants, pickVodVariant } = await import('../lib/vod.ts');
const { analyzeHostedChunks, buildFmp4Clip } = await import('../lib/client/browser-media.ts');

const MASTER_PLAYLIST = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=7896000,RESOLUTION=1920x1080,VIDEO="chunked"
1080p60/index-dvr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3100000,RESOLUTION=1280x720,VIDEO="720p60"
720p60/index-dvr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=852x480,VIDEO="480p30"
480p30/index-dvr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=630000,RESOLUTION=640x360,VIDEO="360p30"
360p30/index-dvr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,VIDEO="160p30"
160p30/index-dvr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=218080,CODECS="mp4a.40.2",VIDEO="audio_only"
audio_only/index-dvr.m3u8
`;

test('hosted VOD imports allow up to 500 MB while local files keep their cap', () => {
  assert.equal(MAX_HOSTED_VOD_MB, 500);
  assert.equal(MAX_HOSTED_VOD_BYTES, 500 * 1024 * 1024);
  assert.equal(MAX_BROWSER_UPLOAD_MB, 100);
  assert.deepEqual(normalizeVodRange('0:00', '60:00'), {
    ok: true,
    range: { startSeconds: 0, lengthSeconds: 3600 },
  });
  assert.deepEqual(normalizeVodRange('0:00', '4:00:00'), {
    ok: true,
    range: { startSeconds: 0, lengthSeconds: 14400 },
  });
  assert.equal(normalizeVodRange('0:00', '4:00:01').ok, false);
});

test('a 60-minute Twitch VOD picks the 360p video stream, not Audio Only', () => {
  const variants = parseVodVariants(MASTER_PLAYLIST, 'https://relay.example');
  const audioOnly = variants.find((variant) => variant.url.endsWith('/audio_only/index-dvr.m3u8'));
  assert.equal(audioOnly?.height, 0, 'Audio Only must have no video height');

  const chosen = pickVodVariant(variants, 3600, MAX_HOSTED_VOD_BYTES * 0.9, 1.2);
  assert.equal(chosen?.height, 360);
  assert.match(chosen?.url ?? '', /\/360p30\/index-dvr\.m3u8$/);
});

test('an over-budget VOD falls back to the lowest video stream, not Audio Only', () => {
  const variants = parseVodVariants(MASTER_PLAYLIST, 'https://relay.example');
  const chosen = pickVodVariant(variants, 3600, 1, 1.2);
  assert.equal(chosen?.height, 160);
  assert.match(chosen?.url ?? '', /\/160p30\/index-dvr\.m3u8$/);
});

test('an audio-only playlist still returns its audio variant', () => {
  const variants = parseVodVariants(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\naudio.m3u8\n',
    'https://relay.example',
  );
  const chosen = pickVodVariant(variants, 3600, 1, 1.2);
  assert.equal(chosen?.height, 0);
  assert.equal(chosen?.url, 'https://relay.example/audio.m3u8');
});

function mp4Bytes(...arrays) {
  const total = arrays.reduce((sum, item) => sum + item.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const item of arrays) {
    out.set(item, offset);
    offset += item.length;
  }
  return out;
}

function mp4Ascii(text) {
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

function mp4U32(value) {
  return Uint8Array.of((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
}

function mp4U64(value) {
  const high = Math.floor(value / 0x100000000);
  return mp4Bytes(mp4U32(high), mp4U32(value - high * 0x100000000));
}

function mp4Box(type, ...bodies) {
  const body = mp4Bytes(...bodies);
  return mp4Bytes(mp4U32(body.length + 8), mp4Ascii(type), body);
}

function mp4FullBox(version) {
  return mp4U32(version << 24);
}

function scanMp4(bytes, start, end) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    assert.ok(size >= 8 && offset + size <= end, `invalid ${type} box`);
    boxes.push({ type, body: offset + 8, start: offset, end: offset + size });
    offset += size;
  }
  return boxes;
}

test('long VOD analysis reports progress for every chunk', async () => {
  const updates = [];
  const analysis = await analyzeHostedChunks(
    [1, 2, 3].map((index) => ({
      startSeconds: (index - 1) * 20,
      duration: 20,
      load: async () => {
        throw new Error('unreadable chunk');
      },
    })),
    60,
    (done, total) => updates.push([done, total]),
  );
  assert.deepEqual(updates, [
    [1, 3],
    [2, 3],
    [3, 3],
  ]);
  assert.equal(analysis.duration, 60);
  assert.ok(analysis.moments.length >= 1);
});

test('a 4-hour VOD assembles with 64-bit MP4 durations', async () => {
  const timescale = 1_000_000;
  const sampleDuration = 4_400_000;
  const segmentCount = 1000;
  const totalDuration = sampleDuration * segmentCount;
  assert.ok(totalDuration > 0xffffffff, 'the test duration must overflow 32 bits');

  const zeros = (length) => new Uint8Array(length);
  const mvhd = mp4Box(
    'mvhd',
    mp4FullBox(0),
    mp4U32(0),
    mp4U32(0),
    mp4U32(timescale),
    mp4U32(0),
    zeros(80),
  );
  const tkhd = mp4Box(
    'tkhd',
    mp4FullBox(0),
    mp4U32(0),
    mp4U32(0),
    mp4U32(1),
    mp4U32(0),
    mp4U32(0),
    zeros(60),
  );
  const mdhd = mp4Box(
    'mdhd',
    mp4FullBox(0),
    mp4U32(0),
    mp4U32(0),
    mp4U32(timescale),
    mp4U32(0),
    zeros(4),
  );
  const hdlr = mp4Box('hdlr', mp4FullBox(0), mp4U32(0), mp4Ascii('vide'), zeros(12));
  const stsd = mp4Box('stsd', mp4FullBox(0), mp4U32(0));
  const init = mp4Bytes(
    mp4Box('ftyp', mp4Ascii('isom'), mp4U32(0), mp4Ascii('isom')),
    mp4Box('moov', mvhd, mp4Box('trak', tkhd, mp4Box('mdia', mdhd, hdlr, mp4Box('minf', mp4Box('stbl', stsd))))),
  );

  function makeSegment() {
    const buildMoof = (dataOffset) =>
      mp4Box(
        'moof',
        mp4Box(
          'traf',
          mp4Box('tfhd', mp4U32(0x020000), mp4U32(1)),
          mp4Box(
            'trun',
            mp4U32(0x000301),
            mp4U32(1),
            mp4U32(dataOffset),
            mp4U32(sampleDuration),
            mp4U32(4),
          ),
        ),
      );
    const probe = buildMoof(0);
    return mp4Bytes(buildMoof(probe.length + 8), mp4Box('mdat', new Uint8Array(4)));
  }

  const blob = buildFmp4Clip(
    init,
    Array.from({ length: segmentCount }, () => makeSegment()),
  );
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const moov = scanMp4(bytes, 0, bytes.length).find((box) => box.type === 'moov');
  assert.ok(moov, 'the built video has a moov box');
  const children = scanMp4(bytes, moov.body, moov.end);
  const mvhdOut = children.find((box) => box.type === 'mvhd');
  assert.equal(bytes[mvhdOut.body], 1, 'mvhd uses version 1');
  assert.equal(view.getBigUint64(mvhdOut.body + 24), BigInt(totalDuration));

  const trak = children.find((box) => box.type === 'trak');
  const trakChildren = scanMp4(bytes, trak.body, trak.end);
  const tkhdOut = trakChildren.find((box) => box.type === 'tkhd');
  assert.equal(bytes[tkhdOut.body], 1, 'tkhd uses version 1');
  assert.equal(view.getBigUint64(tkhdOut.body + 28), BigInt(totalDuration));

  const mdia = trakChildren.find((box) => box.type === 'mdia');
  const mdhdOut = scanMp4(bytes, mdia.body, mdia.end).find((box) => box.type === 'mdhd');
  assert.equal(bytes[mdhdOut.body], 1, 'mdhd uses version 1');
  assert.equal(view.getBigUint64(mdhdOut.body + 24), BigInt(totalDuration));
});
