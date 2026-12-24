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
