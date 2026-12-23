/**
 * Hosted preview smoke checks for Clutch.
 *
 * Run after each preview deploy:
 *   npm run smoke:hosted
 *
 * Browser setup (Playwright Chromium and Linux libraries) is automatic on the
 * first run. To run it alone:
 *   npm run smoke:hosted:setup
 *
 * The browser check runs the deployed page and compares its build id with the
 * local source, so a stale preview fails the check.
 *
 * The script waits for the deployed page to show the local build id before it
 * runs page checks. This covers short deploy propagation delays.
 *
 * Env overrides:
 *   CLUTCH_HOSTED_URL              default https://clutch-9s2bbi-preview.freebuff.site
 *   HOSTED_SMOKE_DEPLOY_WAIT_MS    how long to wait for the new build (default 30000)
 *   HOSTED_SMOKE_STREAM_URL        public HLS stream used for live start and proxy checks
 *   HOSTED_SMOKE_LIVE_URL          public live HLS stream used for the auto-clip checks
 *                                  (default: Unified Streaming live demo, MPEG-TS)
 *   HOSTED_SMOKE_BYTERANGE_URL     public HLS stream that uses byte ranges
 *                                  (default: Apple fMP4 advanced example)
 *   HOSTED_SMOKE_TWITCH_CHANNEL    Twitch channel to use for the auto-clip checks instead
 *                                  of HOSTED_SMOKE_LIVE_URL (uses fMP4 segments)
 *
 * The script never logs secrets. It sends a short speech WAV to Deepgram through
 * /api/transcribe, then uses a 12-request burst with a wrong content type to
 * verify the rate limit without making more Deepgram calls. If speech
 * transcription is rate-limited, that check is reported as SKIP with no wait.
 * The browser check does not call /api/transcribe, so it cannot spend the limit.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBuildId } from './build-id.mjs';
import { checkHostedBrowserPage } from './hosted-browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildId = computeBuildId(root);
const baseUrl = (
  process.env.CLUTCH_HOSTED_URL || 'https://clutch-9s2bbi-preview.freebuff.site'
).replace(/\/+$/, '');
const origin = new URL(baseUrl).origin;
const streamUrl =
  process.env.HOSTED_SMOKE_STREAM_URL || 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
const liveUrl =
  process.env.HOSTED_SMOKE_LIVE_URL ||
  'https://demo.unified-streaming.com/k8s/live/stable/live.isml/live.m3u8';
const byteRangeUrl =
  process.env.HOSTED_SMOKE_BYTERANGE_URL ||
  'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8';
const liveTwitch = (process.env.HOSTED_SMOKE_TWITCH_CHANNEL || '').trim();
const speechPath = path.join(root, 'scripts', 'fixtures', 'live-speech-smoke.wav');

const sameOriginHeaders = {
  Origin: origin,
  'Sec-Fetch-Site': 'same-origin',
};

let failed = 0;
let skipped = 0;
let signedPlaybackUrl = '';
let previewRequestsFromScript = 0;
let browserPreviewRequests = { total: 0, cached: 0 };
const deployWaitMs = (() => {
  const raw = Number(process.env.HOSTED_SMOKE_DEPLOY_WAIT_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 30_000;
})();

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    if (detail && typeof detail === 'object' && detail.skip) {
      skipped += 1;
      console.log(`SKIP  ${name} (${detail.detail})`);
      return;
    }
    console.log(`PASS  ${name}${detail ? ` (${detail})` : ''}`);
  } catch (error) {
    failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`FAIL  ${name}: ${message}`);
  }
}

function fetchWithTimeout(url, options = {}, timeoutMs = 20_000) {
  const target = String(url);
  if (target === baseUrl || target.startsWith(`${baseUrl}/`)) previewRequestsFromScript += 1;
  return fetch(url, {
    ...options,
    headers: { ...(options.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function startLive(body) {
  const response = await fetchWithTimeout(`${baseUrl}/api/live/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...sameOriginHeaders },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

async function fetchOk(url, label, timeoutMs = 20_000, headers = {}) {
  const response = await fetchWithTimeout(url, { cache: 'no-store', headers }, timeoutMs);
  assert(response.ok, `${label} returned status ${response.status}`);
  return response;
}

function firstPlaylistEntry(text) {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#')) || null
  );
}

async function checkDeployedBuild() {
  await check('deployed preview serves local build', async () => {
    const deadline = Date.now() + deployWaitMs;
    let last = 'no response';
    for (;;) {
      try {
        const response = await fetchWithTimeout(
          `${baseUrl}/?smoke=${Date.now()}`,
          { headers: { Accept: 'text/html' }, cache: 'no-store' },
          15_000,
        );
        if (response.ok) {
          const html = await response.text();
          const match = /data-clutch-build="([^"]*)"/.exec(html);
          last = match ? match[1] : 'missing build id';
          if (last === buildId) return `build ${buildId}`;
        } else {
          last = `status ${response.status}`;
          await response.arrayBuffer().catch(() => new ArrayBuffer(0));
        }
      } catch (error) {
        last = error instanceof Error ? error.message.split('\n')[0] : String(error);
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(
      `The preview did not serve build ${buildId} within ${Math.round(deployWaitMs / 1000)}s (last: ${last}). Deploy the preview again or wait for the deploy to finish.`,
    );
  });
}

async function checkHealth() {
  await check('health reports Workers runtime', async () => {
    const response = await fetchOk(`${baseUrl}/api/health`, 'health');
    assert(
      (response.headers.get('cache-control') || '').includes('no-store'),
      'health response is missing Cache-Control: no-store',
    );
    const body = await response.json();
    assert(body?.ok === true, 'health ok is not true');
    assert(body?.runtime === 'workers', `runtime is ${body?.runtime}`);
    assert(
      body?.twitchLookup && typeof body.twitchLookup.cacheHits === 'number',
      'health response has no Twitch lookup status',
    );
    return 'runtime=workers';
  });
}

async function checkPageAndAssets() {
  await check('home page and static assets load', async () => {
    const response = await fetchWithTimeout(
      `${baseUrl}/`,
      { headers: { Accept: 'text/html' }, cache: 'no-store' },
      20_000,
    );
    assert(response.status === 200, `home page returned status ${response.status}`);
    const html = await response.text();
    assert(html.includes('Clutch'), 'home page HTML does not mention Clutch');
    const assets = [
      ...new Set(
        [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map((match) => match[1]),
      ),
    ];
    assert(assets.length > 0, 'home page has no static assets');
    const statuses = await Promise.all(
      assets.map(async (asset) => {
        const assetResponse = await fetchWithTimeout(`${baseUrl}${asset}`, {}, 20_000);
        return { asset, status: assetResponse.status };
      }),
    );
    const broken = statuses.filter((item) => item.status !== 200);
    assert(
      broken.length === 0,
      `broken assets: ${broken.map((item) => `${item.asset} (${item.status})`).join(', ')}`,
    );
    return `${assets.length} assets`;
  });

  await check('demo video asset is served', async () => {
    const response = await fetchWithTimeout(
      `${baseUrl}/demo/stream.mp4`,
      { headers: { Range: 'bytes=0-1023' } },
      20_000,
    );
    assert(
      response.status === 200 || response.status === 206,
      `demo video returned status ${response.status}`,
    );
    const body = await response.arrayBuffer();
    assert(body.byteLength > 0, 'demo video returned an empty body');
    return `status ${response.status}, ${body.byteLength} bytes`;
  });
}

async function checkLiveStart() {
  const body = { url: streamUrl, autoClip: false, windowSeconds: 15 };
  const headers = { 'Content-Type': 'application/json' };

  await check('live start rejects requests from another origin', async () => {
    const crossOrigin = await fetchWithTimeout(`${baseUrl}/api/live/start`, {
      method: 'POST',
      headers: { ...headers, Origin: 'https://example.com', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify(body),
    });
    assert(crossOrigin.status === 403, `cross-origin start returned ${crossOrigin.status}`);
    const noOrigin = await fetchWithTimeout(`${baseUrl}/api/live/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    assert(noOrigin.status === 403, `origin-less start returned ${noOrigin.status}`);
    return '403 on both';
  });

  await check('hosted live start returns a signed relay link', async () => {
    const { status, payload } = await startLive(body);
    assert(status === 200, `start returned ${status}: ${payload.error || 'no body'}`);
    assert(typeof payload.id === 'string' && payload.id.length > 0, 'start response has no id');
    assert(
      typeof payload.playbackUrl === 'string' && payload.playbackUrl.startsWith('/api/live/hls?'),
      'start response has no signed relay path',
    );
    const relay = new URL(payload.playbackUrl, `${baseUrl}/`);
    assert(relay.origin === origin && relay.pathname === '/api/live/hls', 'relay path is not on the preview');
    for (const key of ['url', 'expires', 'scope', 'sig']) {
      assert(relay.searchParams.get(key), `relay path is missing ${key}`);
    }
    signedPlaybackUrl = relay.toString();
    assert(payload.source === 'url', `source is ${payload.source}`);
    return `session ${payload.title || payload.id}`;
  });
}

async function checkHlsProxy() {
  await check('live relay rejects unsigned, changed, and cross-origin links', async () => {
    assert(signedPlaybackUrl, 'no signed relay link from live start');
    const unsigned = await fetchWithTimeout(
      `${baseUrl}/api/live/hls?url=${encodeURIComponent(streamUrl)}`,
      { headers: sameOriginHeaders },
    );
    assert(unsigned.status === 403, `unsigned link returned ${unsigned.status}`);

    const changed = new URL(signedPlaybackUrl);
    changed.searchParams.set('url', 'https://example.com/stream.m3u8');
    const changedResponse = await fetchWithTimeout(changed.toString(), {
      headers: sameOriginHeaders,
    });
    assert(changedResponse.status === 403, `changed link returned ${changedResponse.status}`);

    const changedScope = new URL(signedPlaybackUrl);
    changedScope.searchParams.set('scope', 'example.com');
    const scopeResponse = await fetchWithTimeout(changedScope.toString(), {
      headers: sameOriginHeaders,
    });
    assert(scopeResponse.status === 403, `changed scope returned ${scopeResponse.status}`);

    const crossOrigin = await fetchWithTimeout(signedPlaybackUrl, {
      headers: { Origin: 'https://example.com', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert(crossOrigin.status === 403, `cross-origin signed link returned ${crossOrigin.status}`);

    const noOrigin = await fetchWithTimeout(signedPlaybackUrl);
    assert(noOrigin.status === 403, `origin-less signed link returned ${noOrigin.status}`);

    await Promise.all(
      [unsigned, changedResponse, scopeResponse, crossOrigin, noOrigin].map((response) =>
        response.arrayBuffer().catch(() => new ArrayBuffer(0)),
      ),
    );
    return '403 on all';
  });

  await check('live relay blocks private hosts and non-HTTP starts', async () => {
    const privateStart = await startLive({ url: 'http://127.0.0.1:3000/api/health' });
    if (privateStart.status === 200) {
      assert(typeof privateStart.payload.playbackUrl === 'string', 'private start has no relay path');
      const relay = new URL(privateStart.payload.playbackUrl, `${baseUrl}/`);
      const privateResponse = await fetchWithTimeout(relay.toString(), {
        headers: sameOriginHeaders,
      });
      assert(privateResponse.status === 403, `signed private link returned ${privateResponse.status}`);
      await privateResponse.arrayBuffer().catch(() => new ArrayBuffer(0));
    } else {
      assert(
        privateStart.status === 403 || privateStart.status === 422,
        `private start returned ${privateStart.status}`,
      );
    }

    const fileStart = await startLive({ url: 'file:///etc/passwd' });
    assert(fileStart.status === 422, `file start returned ${fileStart.status}`);
    return 'private refused and file start 422';
  });

  await check('live relay rewrites playlists to signed links and fetches a segment', async () => {
    let nextUrl = signedPlaybackUrl;
    let segmentBytes = 0;
    let segmentType = '';

    for (let depth = 0; depth < 3; depth += 1) {
      const response = await fetchOk(nextUrl, `relay depth ${depth + 1}`, 25_000, sameOriginHeaders);
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('mpegurl') || depth === 0) {
        const text = await response.text();
        assert(text.trimStart().startsWith('#EXTM3U'), 'playlist does not start with #EXTM3U');
        assert(text.includes('/api/live/hls?url='), 'playlist links were not rewritten to the relay');
        const entry = firstPlaylistEntry(text);
        assert(entry, 'playlist has no entries');
        const resolved = new URL(entry, `${baseUrl}/`);
        assert(
          resolved.origin === origin && resolved.pathname === '/api/live/hls',
          'rewritten playlist entry is not a relay link',
        );
        assert(
          resolved.searchParams.get('sig') &&
            resolved.searchParams.get('expires') &&
            resolved.searchParams.get('scope'),
          'rewritten playlist entry is not signed',
        );
        nextUrl = resolved.toString();
        continue;
      }
      const body = await response.arrayBuffer();
      segmentBytes = body.byteLength;
      segmentType = contentType || 'unknown';
      break;
    }

    assert(segmentBytes > 0, 'relay returned an empty segment');
    return `${segmentType}, ${segmentBytes} bytes`;
  });
}

async function checkByteRangeHls() {
  await check('live relay fetches HLS byte-range streams', async () => {
    const { status, payload } = await startLive({
      url: byteRangeUrl,
      autoClip: false,
      windowSeconds: 15,
    });
    assert(status === 200, `byte-range start returned ${status}: ${payload.error || 'no body'}`);
    assert(
      typeof payload.playbackUrl === 'string' && payload.playbackUrl.startsWith('/api/live/hls?'),
      'byte-range start has no signed relay path',
    );
    const pull = await fetchWithTimeout(
      `${baseUrl}/api/live/hls`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...sameOriginHeaders },
        body: JSON.stringify({ playlist: payload.playbackUrl, have: [], limit: 2 }),
      },
      60_000,
    );
    assert(pull.status === 200, `byte-range pull returned ${pull.status}`);
    const bytes = new Uint8Array(await pull.arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert(
      bytes.byteLength >= 8 &&
        bytes[0] === 0x43 &&
        bytes[1] === 0x4c &&
        bytes[2] === 0x42 &&
        bytes[3] === 0x32,
      'byte-range pull response is not valid',
    );
    const headerLength = view.getUint32(4, false);
    assert(
      headerLength > 0 && 8 + headerLength <= bytes.byteLength,
      'byte-range pull response header is invalid',
    );
    let header;
    try {
      header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
    } catch {
      throw new Error('byte-range pull response header is not JSON');
    }
    assert(typeof header.playlist === 'string', 'byte-range pull has no playlist');
    assert(header.playlist.includes('range='), 'byte-range playlist links are missing ranges');
    const keys = Array.isArray(header.keys) ? header.keys : [];
    assert(keys.length >= 2, `expected an init segment and a media segment, got ${keys.length} files`);
    let offset = 8 + headerLength;
    const sizes = [];
    for (let index = 0; index < keys.length; index += 1) {
      assert(offset + 5 <= bytes.byteLength, 'byte-range pull response is truncated');
      const failed = bytes[offset];
      const length = view.getUint32(offset + 1, false);
      offset += 5;
      assert(offset + length <= bytes.byteLength, 'byte-range pull response file is truncated');
      assert(failed === 0 && length > 0, `byte-range pull file ${index + 1} failed`);
      sizes.push(length);
      offset += length;
    }
    assert(offset === bytes.byteLength, 'byte-range pull response has trailing bytes');
    return `${keys.length} files: ${sizes.join(', ')} bytes`;
  });
}

async function checkHostedBrowser() {
  await check('deployed preview page runs live auto-clip and saves a progressive MP4', async () => {
    return checkHostedBrowserPage({
      baseUrl,
      buildId,
      liveUrl,
      twitchChannel: liveTwitch,
      onPreviewRequests: (counts) => {
        browserPreviewRequests = counts;
      },
    });
  });
}

async function checkTranscriptionSpeech() {
  await check('transcription rejects another origin', async () => {
    const response = await fetchWithTimeout(
      `${baseUrl}/api/transcribe`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          Origin: 'https://example.com',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: new Uint8Array([0]),
      },
      20_000,
    );
    assert(response.status === 403, `cross-origin transcribe returned ${response.status}`);
    return '403';
  });

  await check('hosted transcription returns speech words', async () => {
    const wav = await readFile(speechPath);
    const response = await fetchWithTimeout(
      `${baseUrl}/api/transcribe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', ...sameOriginHeaders },
        body: wav,
      },
      60_000,
    );
    const payload = await response.json().catch(() => ({}));
    if (response.status === 429) {
      const retrySeconds = response.headers.get('retry-after') || '60';
      return { skip: true, detail: `rate-limited; retry after ${retrySeconds}s` };
    }
    assert(
      response.status === 200,
      `transcribe returned ${response.status}: ${payload.error || payload.notice || 'no body'}`,
    );
    assert(payload.configured !== false, 'DEEPGRAM_API_KEY is not set on the preview');
    assert(
      Array.isArray(payload.words) && payload.words.length >= 3,
      `expected speech words, got ${Array.isArray(payload.words) ? payload.words.length : 0}`,
    );
    return `${payload.words.length} words`;
  });
}

async function checkTranscriptionRateLimit() {
  await check('transcription rate limit blocks a burst', async () => {
    const total = 12;
    const responses = await Promise.all(
      Array.from({ length: total }, (_, index) =>
        fetchWithTimeout(
          `${baseUrl}/api/transcribe`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain', ...sameOriginHeaders },
            body: `hosted-smoke-${index}`,
          },
          20_000,
        ),
      ),
    );
    const statuses = responses.map((response) => response.status);
    await Promise.all(responses.map((response) => response.arrayBuffer().catch(() => new ArrayBuffer(0))));
    const unexpected = statuses.filter((status) => status !== 415 && status !== 429);
    assert(
      unexpected.length === 0,
      `unexpected statuses in burst: ${[...new Set(unexpected)].join(', ')}`,
    );
    const blocked = responses.filter((response) => response.status === 429);
    assert(blocked.length > 0, `burst was not limited (statuses: ${statuses.join(', ')})`);
    assert(
      blocked.every((response) => response.headers.get('retry-after') === '60'),
      'a 429 response is missing Retry-After: 60',
    );
    const allowed = statuses.filter((status) => status === 415).length;
    return `${allowed} passed origin/content checks, ${blocked.length} blocked with 429`;
  });
}

async function checkHostedGuards() {
  await check('Node-only upload route is disabled on Workers', async () => {
    const response = await fetchWithTimeout(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4' },
      body: new Uint8Array([0, 0, 0, 0]),
    });
    assert(response.status === 501, `upload returned ${response.status}`);
    return '501';
  });
}

console.log(`Hosted smoke checks: ${baseUrl}`);
await checkDeployedBuild();
await checkHealth();
await checkPageAndAssets();
await checkLiveStart();
await checkHlsProxy();
await checkByteRangeHls();
await checkTranscriptionSpeech();
await checkHostedBrowser();
await checkTranscriptionRateLimit();
await checkHostedGuards();
const previewRequestTotal = previewRequestsFromScript + browserPreviewRequests.total;
const previewNetworkRequests =
  previewRequestsFromScript + (browserPreviewRequests.total - browserPreviewRequests.cached);
console.log('');
console.log(
  `Preview requests: ${previewRequestTotal} total (${previewRequestsFromScript} from the smoke script, ${browserPreviewRequests.total} from the browser; ${browserPreviewRequests.cached} browser cache hits, ${previewNetworkRequests} sent to the preview)`,
);

if (failed > 0) {
  console.error(`FAIL: ${failed} hosted smoke check${failed === 1 ? '' : 's'} failed.`);
  process.exitCode = 1;
} else if (skipped > 0) {
  console.log(`PASS: all hosted smoke checks passed (${skipped} skipped).`);
} else {
  console.log('PASS: all hosted smoke checks passed.');
}
