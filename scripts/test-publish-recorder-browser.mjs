/**
 * Browser test for the hosted Publish clip upload path.
 *
 * Records a short 9:16 MP4 clip and a short 9:16 WebM clip in headless Chrome
 * with Clutch's MediaRecorder settings, then sends each file to the real
 * /api/publish/clips route handler. The route measures the file metadata,
 * stores the bytes in a fake R2 bucket, and saves the clip in a fake D1 database.
 *
 * Run: npm run test:publish:recorder
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureHostedBrowser, launchHeadlessChromium } from './setup-hosted-browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtimeUrl = pathToFileURL(path.join(root, 'lib/server/runtime.ts')).href;
const cloudflareMock = `data:text/javascript,${encodeURIComponent(
  'export async function getCloudflareContext() { return { env: globalThis.__publishTestEnv }; }',
)}`;
const workersRuntimeMock = `data:text/javascript,${encodeURIComponent(
  'export function isWorkersRuntime() { return true; }',
)}`;

function resolveSource(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/server') {
      return {
        url: pathToFileURL(path.join(root, 'node_modules/next/server.js')).href,
        shortCircuit: true,
      };
    }
    if (specifier === '@opennextjs/cloudflare') {
      return { url: cloudflareMock, shortCircuit: true };
    }
    let target = null;
    if (specifier.startsWith('@/')) {
      target = resolveSource(path.join(root, specifier.slice(2)));
    } else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      target = resolveSource(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    }
    if (target) {
      const url = pathToFileURL(target).href;
      if (url === runtimeUrl) return { url: workersRuntimeMock, shortCircuit: true };
      return { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { NextRequest } = await import('next/server');
const { POST: uploadClip } = await import('../app/api/publish/clips/route.ts');
const { planFrameExport } = await import('../lib/frames.ts');
const { PUBLISH_WORKSPACE_ID } = await import('../lib/server/publish/config.ts');
const { encryptToken } = await import('../lib/server/publish/crypto.ts');
const { upsertPublishAccount } = await import('../lib/server/publish/store.ts');
const { createFakeDb, createFakeFiles } = await import('./publish-test-fakes.mjs');
const {
  RECORDER_AUDIO_BITS_PER_SECOND,
  RECORDER_FPS,
  RECORDER_MIME_CANDIDATES,
  RECORDER_TIMESLICE_MS,
  RECORDER_VIDEO_BITS_PER_SECOND,
} = await import('../lib/recorder.ts');

const tokenKey = randomBytes(32).toString('base64');
const accountId = '123e4567-e89b-42d3-a456-426614174000';
const aspectRatio = '9:16';
const outputPlan = planFrameExport({ aspectRatio });
const db = createFakeDb();
const files = createFakeFiles();

globalThis.__publishTestEnv = {
  DB: db,
  FILES: files,
  CLUTCH_ACCESS_PASSWORD: 'test-access-password',
  CLUTCH_REQUIRE_AUTH: '1',
  PUBLISH_TOKEN_KEY: tokenKey,
  PUBLISH_REDIRECT_BASE: 'https://clutch.example',
  PUBLISH_YOUTUBE_CLIENT_ID: 'test-client-id',
  PUBLISH_YOUTUBE_CLIENT_SECRET: 'test-client-secret',
};

await upsertPublishAccount(db, {
  id: accountId,
  workspaceId: PUBLISH_WORKSPACE_ID,
  provider: 'youtube',
  providerAccountId: 'UC_recorder_test',
  displayName: 'Recorder Test Channel',
  handle: '@recorder',
  avatarUrl: null,
  accessTokenCipher: await encryptToken('test-access-token', tokenKey),
  refreshTokenCipher: null,
  tokenExpiresAt: null,
  scopes: ['https://www.googleapis.com/auth/youtube.upload'],
  now: Date.now(),
});

function toHeaders(nodeHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (key === 'connection' || key === 'keep-alive' || key === 'transfer-encoding') continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>Clutch recorder test</title>');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/publish/clips') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = new NextRequest(`http://${req.headers.host}${req.url}`, {
        method: 'POST',
        headers: toHeaders(req.headers),
        body: new Uint8Array(Buffer.concat(chunks)),
      });
      const response = await uploadClip(request);
      const payload = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') ?? 'application/json',
        'cache-control': response.headers.get('cache-control') ?? 'no-store',
      });
      res.end(payload);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (error) {
    console.error(
      '[publish-recorder-test] request failed',
      error instanceof Error ? error.message : String(error),
    );
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Test server failed.' }));
  }
});

async function launchBrowser() {
  try {
    return await launchHeadlessChromium();
  } catch {
    await ensureHostedBrowser({ log: () => {} });
    return launchHeadlessChromium();
  }
}

let browser = null;
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The recorder test server has no port.');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  browser = await launchBrowser();
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(baseUrl, { waitUntil: 'load' });
  // A real click gives the page a user gesture so AudioContext can start.
  await page.mouse.click(5, 5);

  const results = await page.evaluate(async (config) => {
    const targets = ['mp4', 'webm'].map((ext) => {
      const candidate = config.candidates.find(
        (item) => item.ext === ext && MediaRecorder.isTypeSupported(item.mime),
      );
      if (!candidate) {
        throw new Error(`This browser cannot record ${ext.toUpperCase()}. Try Google Chrome.`);
      }
      return { ext, mime: candidate.mime, mimeType: `video/${ext}` };
    });

    const canvas = document.createElement('canvas');
    canvas.width = config.width;
    canvas.height = config.height;
    canvas.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;';
    document.body.appendChild(canvas);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('This browser cannot draw the test clip.');

    let frame = 0;
    let running = true;
    const draw = () => {
      if (!running) return;
      frame += 1;
      ctx.fillStyle = `hsl(${(frame * 5) % 360}, 80%, 45%)`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(120, (frame * 24) % 1700, 840, 220);
      ctx.fillStyle = '#101820';
      ctx.fillRect(0, 0, canvas.width, 160);
    };
    draw();
    const timer = setInterval(draw, Math.round(1000 / config.fps));
    const stream = canvas.captureStream(config.fps);

    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    let audioContext = null;
    if (AudioCtor) {
      audioContext = new AudioCtor();
      await audioContext.resume().catch(() => {});
      const oscillator = audioContext.createOscillator();
      oscillator.frequency.value = 320;
      const gain = audioContext.createGain();
      gain.gain.value = 0.2;
      const destination = audioContext.createMediaStreamDestination();
      oscillator.connect(gain);
      gain.connect(destination);
      oscillator.start();
      const audioTrack = destination.stream.getAudioTracks()[0];
      if (audioTrack) stream.addTrack(audioTrack);
    }

    const upload = async (blob, contentType, fileName, duration, shape) => {
      const params = new URLSearchParams({
        accountId: config.accountId,
        title: `Recorded ${fileName}`,
        fileName,
        duration: String(duration),
        aspectRatio: shape,
      });
      const response = await fetch(`/api/publish/clips?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: blob,
      });
      return {
        status: response.status,
        payload: await response.json().catch(() => null),
      };
    };

    const recorded = [];
    try {
      for (const target of targets) {
        const chunks = [];
        const recorder = new MediaRecorder(stream, {
          videoBitsPerSecond: config.videoBitsPerSecond,
          audioBitsPerSecond: config.audioBitsPerSecond,
          mimeType: target.mime,
        });
        recorder.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) chunks.push(event.data);
        };
        const stopped = new Promise((resolve, reject) => {
          recorder.onstop = () => resolve();
          recorder.onerror = () => reject(recorder.error || new Error('MediaRecorder failed.'));
        });
        const startedAt = performance.now();
        recorder.start(config.timesliceMs);
        await new Promise((resolve) =>
          setTimeout(resolve, Math.round(config.recordSeconds * 1000)),
        );
        recorder.stop();
        await stopped;
        const elapsed = performance.now() - startedAt;

        const blob = new Blob(chunks, { type: recorder.mimeType || target.mime });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const sha256 = [...new Uint8Array(digest)]
          .map((value) => value.toString(16).padStart(2, '0'))
          .join('');
        const elapsedSeconds = Number((elapsed / 1000).toFixed(2));
        const declaredDuration = Number((elapsedSeconds + 0.25).toFixed(2));
        const blobType = blob.type.split(';')[0].trim().toLowerCase();
        const contentType = blobType || target.mimeType;
        const fileName = `clutch-browser-recording.${target.ext}`;

        const uploaded = await upload(
          blob,
          contentType,
          fileName,
          declaredDuration,
          config.aspectRatio,
        );
        const wrongShape = await upload(
          blob,
          contentType,
          fileName,
          declaredDuration,
          config.wrongAspectRatio,
        );
        const wrongDuration = await upload(
          blob,
          contentType,
          fileName,
          Number((elapsedSeconds + 1.5).toFixed(2)),
          config.aspectRatio,
        );

        recorded.push({
          ext: target.ext,
          requestedMime: target.mime,
          recorderMime: recorder.mimeType,
          contentType,
          sizeBytes: blob.size,
          elapsedSeconds,
          declaredDuration,
          sha256,
          uploaded,
          wrongShape,
          wrongDuration,
          audioTracks: stream.getAudioTracks().length,
          videoTracks: stream.getVideoTracks().length,
        });
      }
    } finally {
      running = false;
      clearInterval(timer);
      stream.getTracks().forEach((track) => track.stop());
      if (audioContext) await audioContext.close().catch(() => {});
      canvas.remove();
    }
    return recorded;
  }, {
    width: outputPlan.width,
    height: outputPlan.height,
    fps: RECORDER_FPS,
    timesliceMs: RECORDER_TIMESLICE_MS,
    videoBitsPerSecond: RECORDER_VIDEO_BITS_PER_SECOND,
    audioBitsPerSecond: RECORDER_AUDIO_BITS_PER_SECOND,
    candidates: RECORDER_MIME_CANDIDATES,
    recordSeconds: 6,
    accountId,
    aspectRatio,
    wrongAspectRatio: '1:1',
  });

  if (pageErrors.length > 0) {
    throw new Error(`The test page reported errors: ${pageErrors.slice(0, 3).join(' | ')}`);
  }
  if (results.length !== 2) {
    throw new Error(`Expected 2 recorded clips, got ${results.length}.`);
  }

  for (const result of results) {
    const label = result.ext.toUpperCase();
    const expectedMime = `video/${result.ext}`;
    const uploadError = (entry) =>
      entry.payload && typeof entry.payload.error === 'string'
        ? entry.payload.error
        : 'no error message';

    if (result.contentType !== expectedMime) {
      throw new Error(`${label} sent content type ${result.contentType}; expected ${expectedMime}.`);
    }
    if (result.requestedMime !== result.recorderMime) {
      throw new Error(
        `${label} MediaRecorder used ${result.recorderMime}; the test requested ${result.requestedMime}.`,
      );
    }
    if (!RECORDER_MIME_CANDIDATES.some((item) => item.mime === result.requestedMime)) {
      throw new Error(`${label} requested a MIME type that Clutch does not use.`);
    }
    if (result.videoTracks !== 1 || result.audioTracks !== 1) {
      throw new Error(
        `${label} recording had ${result.videoTracks} video and ${result.audioTracks} audio tracks.`,
      );
    }

    if (result.uploaded.status !== 201) {
      throw new Error(
        `${label} upload failed with HTTP ${result.uploaded.status}: ${uploadError(result.uploaded)}`,
      );
    }
    const clip = result.uploaded.payload?.clip;
    if (!clip) throw new Error(`${label} upload returned no clip.`);
    const expectedFileName = `clutch-browser-recording.${result.ext}`;
    if (clip.accountId !== accountId || clip.provider !== 'youtube') {
      throw new Error(`${label} clip was saved for the wrong account or provider.`);
    }
    if (clip.mimeType !== expectedMime) {
      throw new Error(`${label} clip stored MIME type ${clip.mimeType}; expected ${expectedMime}.`);
    }
    if (clip.fileName !== expectedFileName) {
      throw new Error(`${label} clip stored file name ${clip.fileName}.`);
    }
    if (clip.sizeBytes !== result.sizeBytes) {
      throw new Error(
        `${label} clip stored ${clip.sizeBytes} bytes; recorded blob had ${result.sizeBytes}.`,
      );
    }
    if (clip.aspectRatio !== aspectRatio) {
      throw new Error(`${label} clip stored shape ${clip.aspectRatio}; expected ${aspectRatio}.`);
    }
    if (!(clip.durationSeconds > 5)) {
      throw new Error(`${label} clip measured only ${clip.durationSeconds}s.`);
    }
    if (Math.abs(clip.durationSeconds - result.elapsedSeconds) > 0.3) {
      throw new Error(
        `${label} clip measured ${clip.durationSeconds}s; the recording took ${result.elapsedSeconds}s.`,
      );
    }
    if (Math.abs(clip.durationSeconds - result.declaredDuration) <= 0.1) {
      throw new Error(
        `${label} clip stored the client duration ${result.declaredDuration}s instead of the measured duration.`,
      );
    }

    if (
      result.wrongShape.status !== 400 ||
      !/shape does not match/i.test(uploadError(result.wrongShape))
    ) {
      throw new Error(
        `${label} wrong shape returned HTTP ${result.wrongShape.status}: ${uploadError(result.wrongShape)}`,
      );
    }
    if (
      result.wrongDuration.status !== 400 ||
      !/duration does not match/i.test(uploadError(result.wrongDuration))
    ) {
      throw new Error(
        `${label} wrong duration returned HTTP ${result.wrongDuration.status}: ${uploadError(result.wrongDuration)}`,
      );
    }

    const key = `publish/clips/${PUBLISH_WORKSPACE_ID}/${clip.id}.${result.ext}`;
    const row = db.get('SELECT * FROM publish_clips WHERE id = ?', clip.id);
    if (!row) throw new Error(`${label} clip metadata was not saved in D1.`);
    if (
      row.account_id !== accountId ||
      row.provider !== 'youtube' ||
      row.r2_key !== key ||
      row.mime_type !== expectedMime ||
      row.size_bytes !== result.sizeBytes ||
      row.duration_seconds !== clip.durationSeconds ||
      row.aspect_ratio !== aspectRatio
    ) {
      throw new Error(`${label} clip metadata row does not match the measured clip.`);
    }

    const stored = files.objects.get(key);
    if (!stored) throw new Error(`${label} clip bytes were not saved in R2.`);
    if (stored.size !== result.sizeBytes || stored.contentType !== expectedMime) {
      throw new Error(`${label} R2 object size or type does not match the recording.`);
    }
    const storedHash = createHash('sha256').update(stored.bytes).digest('hex');
    if (storedHash !== result.sha256) {
      throw new Error(`${label} stored bytes do not match the recorded blob.`);
    }

    console.log(
      `PASS: ${label} ${result.requestedMime} -> ${clip.durationSeconds.toFixed(3)}s ` +
        `(recorded ${result.elapsedSeconds}s, declared ${result.declaredDuration}s), ` +
        `${clip.aspectRatio}, ${result.sizeBytes} bytes, ${result.videoTracks} video / ` +
        `${result.audioTracks} audio tracks, SHA-256 ${storedHash.slice(0, 12)}`,
    );
  }

  if (files.objects.size !== 2 || db.all('SELECT * FROM publish_clips').length !== 2) {
    throw new Error('Expected exactly 2 stored clips after both uploads.');
  }
  if (files.deletedKeys.length !== 4) {
    throw new Error(
      `Expected 4 rejected uploads to be removed from R2, got ${files.deletedKeys.length}.`,
    );
  }
  console.log('PASS: real MediaRecorder MP4 and WebM clips passed the Publish upload route.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await new Promise((resolve) => server.close(() => resolve()));
}
