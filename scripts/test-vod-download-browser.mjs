/**
 * Browser regression test for VOD link download from a local video file.
 *
 * Serves a local video file from a temporary 127.0.0.1 HTTP server, then
 * imports its link through the VOD link dialog in the hosted-style app. The
 * test mocks the resolve route so no DNS or public host is needed. Fails on
 * page, console, or player errors.
 *
 * Run: npm run build && npm run test:vod-download:browser
 * Optional: CLUTCH_VOD_TEST_FILE=/path/to/video.mp4
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureHostedBrowser, launchHeadlessChromium } from './setup-hosted-browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vodFile =
  process.env.CLUTCH_VOD_TEST_FILE || path.join(root, 'public', 'demo', 'stream.mp4');
const vodPath = '/local-vod.mp4';
let appProcess = null;
let appLog = '';
let vodServer = null;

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
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  if (!port) throw new Error('Could not find a free port for the VOD download browser test.');
  return port;
}

async function startAppServer() {
  if (!existsSync(path.join(root, '.next', 'BUILD_ID'))) {
    throw new Error('Run "npm run build" before the VOD download browser test.');
  }
  const port = await freePort();
  appProcess = spawn(
    process.execPath,
    [
      path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'),
      'start',
      '-p',
      String(port),
      '-H',
      '127.0.0.1',
    ],
    {
      cwd: root,
      env: { ...process.env, CLUTCH_ACCESS_PASSWORD: '', CLUTCH_REQUIRE_AUTH: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  appProcess.stdout.on('data', (chunk) => {
    appLog += String(chunk);
  });
  appProcess.stderr.on('data', (chunk) => {
    appLog += String(chunk);
  });
  let spawnFailed = false;
  appProcess.once('error', (error) => {
    spawnFailed = true;
    appLog += `${error.message}\n`;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !spawnFailed && appProcess.exitCode === null) {
    if (await isReachable(baseUrl)) return baseUrl;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The VOD download test server did not start: ${firstLine(appLog)}`);
}

async function stopAppServer() {
  const child = appProcess;
  appProcess = null;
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

function startVodServer(file) {
  if (!existsSync(file)) throw new Error(`The local VOD test file is missing: ${file}`);
  const size = statSync(file).size;
  const state = { requests: 0 };
  const server = createHttpServer((req, res) => {
    if (req.method !== 'GET' || !req.url?.split('?')[0].endsWith(vodPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    state.requests += 1;
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(size),
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      resolve({ server, port, state });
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
  vodServer = await startVodServer(vodFile);
  const vodUrl = `http://127.0.0.1:${vodServer.port}${vodPath}`;
  const baseUrl = await startAppServer();
  browser = await launchBrowser();
  context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const playerErrors = [];
  let resolveCalls = 0;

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
  // The real resolve route rejects private hosts, so return the local test URL
  // directly. The browser still downloads the file over HTTP from 127.0.0.1.
  await page.route('**/api/vod/resolve', async (route) => {
    resolveCalls += 1;
    const payload = route.request().postDataJSON();
    if (payload?.url !== vodUrl) {
      await route.fulfill({
        status: 422,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unexpected test VOD URL.' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'direct',
        title: 'Local VOD test',
        fileName: 'local-vod.mp4',
        hls: false,
        playbackUrl: vodUrl,
      }),
    });
  });

  // The local Node server rejects /api/transcribe in this Workers build.
  // Return the same response a Workers host sends without a speech key.
  await page.route('**/api/transcribe', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        words: [],
        configured: false,
        notice:
          'Speech-to-text is not connected, so this clip has loudness-ranked moments without captions.',
      }),
    }),
  );

  await page.goto(`${baseUrl}/?vod-download-test=1`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Check a VOD link' }).click();
  await page.locator('#vod-url').fill(vodUrl);
  await page.getByRole('button', { name: 'Check VOD' }).click();
  await page.waitForFunction(
    () => {
      const eyebrow = document.querySelector('.eyebrow')?.textContent || '';
      const modal = document.querySelector('.modal')?.textContent || '';
      return (
        eyebrow.includes('Uploaded VOD') ||
        modal.includes('VOD check failed') ||
        modal.includes('Import failed') ||
        Boolean(document.querySelector('.modal-error'))
      );
    },
    null,
    { timeout: 90_000 },
  );

  const imported = await page.evaluate(() => ({
    eyebrow: document.querySelector('.eyebrow')?.textContent?.trim() || '',
    modal: document.querySelector('.modal')?.textContent?.trim() || '',
    error: document.querySelector('.modal-error')?.textContent?.trim() || '',
    cards: document.querySelectorAll('.moment-card').length,
    saved: [...document.querySelectorAll('.saved-clip-item .auto-clip-chip')].map((el) =>
      el.textContent?.trim(),
    ),
  }));
  if (imported.error || imported.modal.includes('failed') || imported.modal.includes('didn')) {
    throw new Error(`The VOD download failed: ${JSON.stringify(imported)}`);
  }
  if (!imported.eyebrow.includes('Uploaded VOD')) {
    throw new Error(`The page did not open the downloaded VOD: ${JSON.stringify(imported)}`);
  }
  if (imported.cards < 1) throw new Error('The downloaded VOD found no clips.');
  if (imported.saved.length < 1) throw new Error('The downloaded VOD was not saved in Saved clips.');
  if (resolveCalls !== 1) throw new Error(`Expected 1 VOD resolve call, got ${resolveCalls}.`);
  if (vodServer.state.requests < 1) throw new Error('The app did not request the local VOD file.');

  await page.waitForFunction(
    () => {
      const video = document.querySelector('.phone-video-fg');
      return Boolean(
        video &&
          video.readyState >= 2 &&
          Number.isFinite(video.duration) &&
          video.duration > 0 &&
          video.videoWidth > 0,
      );
    },
    null,
    { timeout: 20_000 },
  );
  const preview = await page.evaluate(() => {
    const video = document.querySelector('.phone-video-fg');
    return {
      phoneError: document.querySelector('.phone-error')?.textContent?.trim() || '',
      duration: video ? Number(video.duration.toFixed(2)) : null,
      width: video?.videoWidth ?? 0,
      height: video?.videoHeight ?? 0,
      videoError: video?.error ? `MediaError ${video.error.code}: ${video.error.message}` : '',
    };
  });
  if (preview.phoneError) playerErrors.push(`Preview box: ${preview.phoneError}`);
  if (preview.videoError) playerErrors.push(`Preview video: ${preview.videoError}`);
  failOnErrors('Downloading the VOD link');

  await page.locator('.moment-card').first().click();
  await page.waitForTimeout(500);
  const player = await page.evaluate(() => {
    const video = document.querySelector('.phone-video-fg');
    return {
      selected: document
        .querySelector('.moment-card.is-selected .moment-title')
        ?.textContent?.trim(),
      phoneError: document.querySelector('.phone-error')?.textContent?.trim() || '',
      playDisabled: Boolean(document.querySelector('.play-btn')?.disabled),
      currentTime: video ? Number(video.currentTime.toFixed(2)) : null,
    };
  });
  if (!player.selected) throw new Error('Selecting the downloaded VOD clip did not open it.');
  if (player.phoneError) playerErrors.push(`Player box: ${player.phoneError}`);
  if (player.playDisabled) playerErrors.push('Selecting the clip disabled the play button.');
  failOnErrors('Playing the downloaded VOD clip');

  console.log(
    `PASS: downloaded ${path.basename(vodFile)} through the VOD link form, showed ${imported.cards} clip(s), and loaded a ${preview.width}x${preview.height} preview without errors.`,
  );
} catch (error) {
  const lines = [error instanceof Error ? error.message : String(error)];
  if (appLog && lines[0].includes('test server')) {
    lines.push(appLog.trim().split('\n').slice(-4).join(' | '));
  }
  console.error(`FAIL: ${lines.join('\n')}`);
  process.exitCode = 1;
} finally {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (vodServer) {
    await new Promise((resolve) => vodServer.server.close(resolve));
  }
  await stopAppServer();
}
