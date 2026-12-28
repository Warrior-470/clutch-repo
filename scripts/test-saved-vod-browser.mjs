/**
 * Browser regression test for the saved VOD player.
 *
 * Seeds one saved VOD in browser storage, opens it from Saved clips, then
 * selects every clip from the moment list and the timeline. Fails on page,
 * console, or player errors.
 *
 * Run: npm run build && npm run test:saved-vod:browser
 * Optional: CLUTCH_TEST_URL=https://preview.example (uses an existing server)
 */
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureHostedBrowser, launchHeadlessChromium } from './setup-hosted-browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configuredUrl = (process.env.CLUTCH_TEST_URL || '').trim().replace(/\/+$/, '');
let serverProcess = null;
let serverLog = '';

const uploadId = '22222222-2222-4222-8222-222222222222';
const savedTitle = 'Saved VOD regression';
const clips = [
  { id: 'one', start: 4, end: 16, title: 'FIRST SAVED CLIP', score: 96 },
  { id: 'two', start: 18, end: 31, title: 'SECOND SAVED CLIP', score: 92 },
  { id: 'three', start: 32, end: 45, title: 'THIRD SAVED CLIP', score: 88 },
  { id: 'four', start: 48, end: 59, title: 'FOURTH SAVED CLIP', score: 86 },
  { id: 'five', start: 60, end: 71, title: 'FIFTH SAVED CLIP', score: 84 },
];

function buildAnalysis() {
  return {
    duration: 72,
    moments: clips.map((clip) => {
      const cues = [];
      for (let t = clip.start + 0.2; t + 1.4 <= clip.end; t += 1.8) {
        cues.push({
          start: t,
          end: Math.min(t + 1.4, clip.end),
          words: ['SAVED', 'CLIP', 'TEST', String(Math.round(t))],
          accent: 2,
        });
      }
      return {
        id: clip.id,
        start: clip.start,
        end: clip.end,
        title: clip.title,
        recommendedTitles: [clip.title],
        recommendedHeaders: [`HEADER ${clip.id.toUpperCase()}`],
        summary: `Saved VOD test clip ${clip.id}.`,
        tags: ['Saved VOD test'],
        score: clip.score,
        factors: {
          hook: clip.score,
          energy: clip.score,
          emotion: clip.score,
          pacing: clip.score,
        },
        cues,
      };
    }),
    energy: Array.from({ length: 144 }, (_, index) => 0.2 + 0.6 * Math.abs(Math.sin(index / 7))),
    transcript: false,
    evenSplit: false,
  };
}

function firstLine(error) {
  return String(error?.message || error).split('\n')[0].slice(0, 300);
}

async function isReachable(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  if (!port) throw new Error('Could not find a free port for the saved VOD browser test.');
  return port;
}

async function startServer() {
  if (!existsSync(path.join(root, '.next', 'BUILD_ID'))) {
    throw new Error('Run "npm run build" before the saved VOD browser test.');
  }
  const port = await freePort();
  serverProcess = spawn(
    process.execPath,
    [
      path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'),
      'start',
      '-p',
      String(port),
      '-H',
      '127.0.0.1',
    ],
    { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  serverProcess.stdout.on('data', (chunk) => {
    serverLog += String(chunk);
  });
  serverProcess.stderr.on('data', (chunk) => {
    serverLog += String(chunk);
  });
  let spawnFailed = false;
  serverProcess.once('error', (error) => {
    spawnFailed = true;
    serverLog += `${error.message}\n`;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !spawnFailed && serverProcess.exitCode === null) {
    if (await isReachable(baseUrl)) return baseUrl;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The saved VOD test server did not start: ${firstLine(serverLog)}`);
}

async function resolveBaseUrl() {
  if (!configuredUrl) return startServer();
  if (!(await isReachable(configuredUrl))) {
    throw new Error(`CLUTCH_TEST_URL is not reachable: ${configuredUrl}`);
  }
  return configuredUrl;
}

async function stopServer() {
  const child = serverProcess;
  serverProcess = null;
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function launchBrowser() {
  try {
    return await launchHeadlessChromium();
  } catch {
    await ensureHostedBrowser();
    return launchHeadlessChromium();
  }
}

let browser = null;
let context = null;
try {
  const baseUrl = await resolveBaseUrl();
  browser = await launchBrowser();
  context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const playerErrors = [];

  const failOnErrors = (step) => {
    const found = [
      ...pageErrors.map((message) => `page error: ${message}`),
      ...consoleErrors.map((message) => `console error: ${message}`),
      ...playerErrors,
    ];
    if (found.length > 0) {
      throw new Error(`${step} reported errors: ${found.join(' | ')}`);
    }
  };

  page.on('pageerror', (error) => pageErrors.push(firstLine(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(firstLine(message.text()));
  });

  await page.goto(`${baseUrl}/?saved-vod-test=1`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(
    async ({ id, title, analysis }) => {
      const response = await fetch('/demo/stream.mp4');
      if (!response.ok) throw new Error(`Could not load the demo video (status ${response.status}).`);
      const blob = await response.blob();
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('clutch-uploads', 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains('uploads')) {
            request.result.createObjectStore('uploads', { keyPath: 'uploadId' });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Could not open browser storage.'));
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction('uploads', 'readwrite');
          tx.objectStore('uploads').put({
            uploadId: id,
            title,
            duration: analysis.duration,
            blob,
            analysis,
            createdAt: Date.now(),
          });
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error('Could not seed the saved VOD.'));
        });
      } finally {
        db.close();
      }
      localStorage.removeItem('clutch-uploads:active');
      localStorage.removeItem('clutch-hosted-clips:active');
    },
    { id: uploadId, title: savedTitle, analysis: buildAnalysis() },
  );

  // Reload so the page lists the saved VOD in Saved clips, then open it.
  await page.reload({ waitUntil: 'domcontentloaded' });
  const savedChip = page.locator('.saved-clip-item .auto-clip-chip', { hasText: savedTitle });
  await savedChip.waitFor({ state: 'visible', timeout: 15_000 });
  await savedChip.click();
  await page.waitForFunction(
    () => (document.querySelector('.eyebrow')?.textContent || '').includes('Uploaded VOD'),
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('.moment-card').length === expected &&
      document.querySelectorAll('.highlight').length === expected,
    clips.length,
    { timeout: 10_000 },
  );
  await page.waitForFunction(
    () => {
      const video = document.querySelector('.phone-video-fg');
      return Boolean(video && video.readyState >= 2 && video.duration > 0);
    },
    null,
    { timeout: 20_000 },
  );
  failOnErrors('Opening the saved VOD');

  const readPlayerState = () =>
    page.evaluate(() => {
      const video = document.querySelector('.phone-video-fg');
      const playButton = document.querySelector('.play-btn');
      return {
        selected: document
          .querySelector('.moment-card.is-selected .moment-title')
          ?.textContent?.trim(),
        phoneError: document.querySelector('.phone-error')?.textContent?.trim() || '',
        videoError: video?.error ? `MediaError ${video.error.code}: ${video.error.message}` : '',
        playDisabled: Boolean(playButton?.disabled),
        currentTime: video ? Number(video.currentTime.toFixed(2)) : null,
        readyState: video?.readyState ?? 0,
      };
    });

  const selectClip = async (source, index) => {
    const clip = clips[index];
    const target =
      source === 'moment list'
        ? page.locator('.moment-card').nth(index)
        : page.locator('.highlight').nth(index);
    await target.click({ timeout: 10_000 });
    try {
      await page.waitForFunction(
        ({ title, start, end }) => {
          const selected = document
            .querySelector('.moment-card.is-selected .moment-title')
            ?.textContent?.trim();
          const video = document.querySelector('.phone-video-fg');
          return Boolean(
            selected === title &&
              video &&
              video.readyState >= 1 &&
              Number.isFinite(video.currentTime) &&
              video.currentTime >= start - 0.1 &&
              video.currentTime <= end + 0.1,
          );
        },
        { title: clip.title, start: clip.start, end: clip.end },
        { timeout: 6_000 },
      );
    } catch {
      const state = await readPlayerState();
      throw new Error(
        `${source} clip ${index + 1} did not open ${clip.title}: ${JSON.stringify(state)}`,
      );
    }
    const state = await readPlayerState();
    if (state.selected !== clip.title) {
      throw new Error(`${source} clip ${index + 1} selected "${state.selected}" instead of "${clip.title}".`);
    }
    if (state.phoneError) playerErrors.push(`${source} clip ${index + 1} player box: ${state.phoneError}`);
    if (state.videoError) playerErrors.push(`${source} clip ${index + 1} video: ${state.videoError}`);
    if (state.playDisabled) playerErrors.push(`${source} clip ${index + 1} disabled the play button.`);
    failOnErrors(`Selecting clip ${index + 1} from the ${source}`);
  };

  for (let index = 0; index < clips.length; index += 1) {
    await selectClip('moment list', index);
  }
  for (let index = 0; index < clips.length; index += 1) {
    await selectClip('timeline', index);
  }

  console.log(
    `PASS: opened the saved VOD and selected all ${clips.length} clips from the moment list and timeline without errors.`,
  );
} catch (error) {
  const lines = [error instanceof Error ? error.message : String(error)];
  if (serverLog && lines[0].includes('test server')) {
    lines.push(serverLog.trim().split('\n').slice(-4).join(' | '));
  }
  console.error(`FAIL: ${lines.join('\n')}`);
  process.exitCode = 1;
} finally {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  await stopServer();
}
