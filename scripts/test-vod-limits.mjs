/**
 * Regression tests for the hosted VOD size limits in the dialog copy and errors.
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

const { MAX_DIRECT_VOD_MB, MAX_HOSTED_VOD_MB } = await import('../lib/upload.ts');
const {
  DIRECT_VOD_TOO_LARGE_ERROR,
  VOD_HOSTED_LIMIT_HINT,
  VOD_LINK_HELP,
  VOD_RANGE_HELP,
  VOD_SEGMENT_TOO_LARGE_ERROR,
  VOD_TOO_LARGE_ERROR,
} = await import('../lib/vod-copy.ts');
const { downloadHostedVod } = await import('../lib/client/vod-import.ts');

test('hosted VOD limits keep 40 MB for direct links and 500 MB for Twitch/HLS', () => {
  assert.equal(MAX_DIRECT_VOD_MB, 40);
  assert.equal(MAX_HOSTED_VOD_MB, 500);
});

test('VOD dialog copy shows both hosted link limits', () => {
  assert.match(VOD_LINK_HELP, /HLS \(\.m3u8\) links can be up to 500 MB/);
  assert.match(VOD_LINK_HELP, /Direct MP4, MOV, M4V, WebM, or MKV links must be 40 MB or less/);
  assert.match(VOD_RANGE_HELP, /Twitch VOD and HLS parts can be up to 60 minutes and 500 MB/);
  assert.match(VOD_RANGE_HELP, /Direct video links must be 40 MB or less/);
  assert.match(VOD_HOSTED_LIMIT_HINT, /HLS up to 500 MB/);
  assert.match(VOD_HOSTED_LIMIT_HINT, /direct video up to 40 MB/);
});

test('VOD size errors use the same hosted limits', () => {
  assert.match(VOD_TOO_LARGE_ERROR, /larger than the 500 MB hosted preview limit/);
  assert.match(VOD_TOO_LARGE_ERROR, /direct video link of 40 MB or less/);
  assert.match(VOD_SEGMENT_TOO_LARGE_ERROR, /larger than the 500 MB hosted preview limit/);
  assert.match(DIRECT_VOD_TOO_LARGE_ERROR, /larger than the 40 MB limit for direct links/);
  assert.match(DIRECT_VOD_TOO_LARGE_ERROR, /Use a Twitch VOD or HLS link/);
});

test('a 413 direct-link download reports the 40 MB direct limit', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 413 });
  try {
    await assert.rejects(
      downloadHostedVod(
        { kind: 'direct', title: 'Direct VOD', playbackUrl: '/api/live/hls?sig=test' },
        new AbortController().signal,
        () => {},
      ),
      (error) => {
        assert.equal(error.message, DIRECT_VOD_TOO_LARGE_ERROR);
        assert.match(error.message, /40 MB/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an oversized HLS VOD reports both hosted limits', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { location: { origin: 'https://clutch.example' } };
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('master')) {
      return new Response(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1280x720\n/api/live/hls?sig=variant\n',
      );
    }
    if (url.includes('variant')) {
      return new Response('#EXTM3U\n#EXTINF:3600,\n/api/live/hls?sig=segment\n');
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    await assert.rejects(
      downloadHostedVod(
        {
          kind: 'twitch-vod',
          title: 'Long VOD',
          hls: true,
          durationSeconds: 3600,
          startSeconds: 0,
          lengthSeconds: 3600,
          playbackUrl: '/api/live/hls?sig=master',
        },
        new AbortController().signal,
        () => {},
      ),
      (error) => {
        assert.equal(error.message, VOD_TOO_LARGE_ERROR);
        assert.match(error.message, /500 MB/);
        assert.match(error.message, /40 MB/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});
