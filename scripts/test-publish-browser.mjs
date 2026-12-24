/**
 * Browser regression test for the Publish target picker.
 *
 * Posts one uploaded clip to one account, then selects a second account and
 * cross-posts the same clip. The picker must stay usable after the first post.
 *
 * Run: npm run build && npm run test:publish:browser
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
let pageErrors = [];

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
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
  if (!port) throw new Error('Could not find a free port for the browser test server.');
  return port;
}

async function startServer() {
  if (!existsSync(path.join(root, '.next', 'BUILD_ID'))) {
    throw new Error('Run "npm run build" before the Publish browser test.');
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
  throw new Error('The browser test server did not start.');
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
    acceptDownloads: true,
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const youtubeId = '11111111-1111-4111-8111-111111111111';
  const tiktokId = '33333333-3333-4333-8333-333333333333';
  const clipId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const accounts = [
    {
      id: youtubeId,
      provider: 'youtube',
      displayName: 'Seed Channel',
      handle: '@seed',
      avatarUrl: null,
      expiresAt: null,
      connectedAt: 1,
    },
    {
      id: tiktokId,
      provider: 'tiktok',
      displayName: 'TT User',
      handle: '@creator',
      avatarUrl: null,
      expiresAt: null,
      connectedAt: 2,
    },
  ];
  const providers = [
    { id: 'youtube', label: 'YouTube' },
    { id: 'tiktok', label: 'TikTok' },
  ];
  const posts = [];
  const isPath = (pathname) => (url) => url.pathname === pathname;

  await page.route(isPath('/api/export'), (route) =>
    route.fulfill({
      status: 200,
      contentType: 'video/mp4',
      body: Buffer.alloc(2048),
    }),
  );
  await page.route(isPath('/api/publish/status'), (route) =>
    json(route, { enabled: true, providers }),
  );
  await page.route(isPath('/api/publish/accounts'), (route) =>
    json(route, { accounts }),
  );
  await page.route(/^.*\/api\/publish\/accounts\/[^/]+\/privacy-options$/, (route) => {
    const accountId = new URL(route.request().url()).pathname.split('/')[4];
    return json(route, {
      privacyOptions:
        accountId === tiktokId ? [{ value: 'public', label: 'Public' }] : [],
    });
  });
  await page.route(isPath('/api/publish/clips/recoverable'), (route) =>
    json(route, { clips: [] }),
  );
  await page.route(isPath('/api/publish/history'), (route) => json(route, { entries: [] }));
  await page.route(isPath('/api/publish/clips'), (route) =>
    json(
      route,
      {
        clip: {
          id: clipId,
          accountId: youtubeId,
          provider: 'youtube',
          title: 'The comeback starts here',
          fileName: 'clutch-clip-02.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 2048,
          durationSeconds: 14,
          aspectRatio: '9:16',
          createdAt: 1,
        },
      },
      201,
    ),
  );
  await page.route(/^.*\/api\/publish\/clips\/[^/]+\/post(?:\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/^\/api\/publish\/clips\/([^/]+)\/post$/);
    const requestedClipId = match ? decodeURIComponent(match[1]) : '';
    const accountId = url.searchParams.get('accountId') ?? '';
    const account = accounts.find((item) => item.id === accountId);
    if (!account) {
      await json(route, { error: 'Unknown test account.' }, 404);
      return;
    }
    posts.push({
      clipId: requestedClipId,
      accountId,
      provider: account.provider,
      details: route.request().postDataJSON(),
    });
    const videoId = account.provider === 'youtube' ? 'YT_TARGET_1' : '7150000000000000001';
    const videoUrl =
      account.provider === 'youtube'
        ? `https://www.youtube.com/watch?v=${videoId}`
        : `https://www.tiktok.com/@creator/video/${videoId}`;
    await json(
      route,
      {
        post: {
          clipId: requestedClipId,
          accountId,
          provider: account.provider,
          videoId,
          videoUrl,
          postedAt: Date.now(),
        },
      },
      201,
    );
  });

  await page.goto(`${baseUrl}/?publish-browser-test=1`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Export 9:16 clip/i }).click();
  await page.getByText('Clip ready to post.', { exact: true }).waitFor({ timeout: 90_000 });

  const section = page.locator('.publish-panel');
  await section.getByRole('button', { name: /Upload clip/i }).click();
  await section.getByText('YouTube post details', { exact: false }).waitFor({ timeout: 15_000 });

  await section.getByRole('button', { name: /Post to YouTube/i }).click();
  await section.getByText('Posted to 1 account.', { exact: false }).waitFor({ timeout: 10_000 });
  await section.locator('.publish-post-link', { hasText: 'YouTube' }).waitFor({ timeout: 5_000 });
  if (posts.length !== 1) throw new Error(`Expected 1 post after the YouTube post, got ${posts.length}.`);
  if (posts[0].accountId !== youtubeId || posts[0].clipId !== clipId) {
    throw new Error('The first post did not use the uploaded clip and YouTube account.');
  }

  const picker = section.locator('.publish-accounts');
  if (!(await picker.isVisible())) {
    throw new Error('The target picker disappeared after the first post.');
  }
  const tiktokButton = section.getByRole('button', { name: /TT User/ });
  if (!(await tiktokButton.isEnabled())) {
    throw new Error('The second account target is disabled after the first post.');
  }
  const chooseTarget = section.getByRole('button', { name: 'Choose a target', exact: true });
  if (!(await chooseTarget.isDisabled())) {
    throw new Error('The post button is enabled when no unposted target is selected.');
  }
  if ((await section.locator('.publish-error').count()) > 0) {
    throw new Error('Publish showed an error after the first post.');
  }

  await tiktokButton.click();
  await section.getByText('TikTok post details', { exact: false }).waitFor({ timeout: 5_000 });
  const tiktokPrivacy = section.locator('.publish-target-card .publish-select').first();
  await tiktokPrivacy.waitFor({ timeout: 5_000 });
  if ((await tiktokPrivacy.inputValue()) !== 'public') {
    throw new Error('TikTok privacy did not follow the creator-info choices.');
  }
  const tiktokPrivacyLabels = await tiktokPrivacy.locator('option').allTextContents();
  if (tiktokPrivacyLabels.length !== 1 || tiktokPrivacyLabels[0].trim() !== 'Public') {
    throw new Error(`Unexpected TikTok privacy choices: ${tiktokPrivacyLabels.join(', ')}`);
  }
  await section.getByRole('button', { name: /Post to TikTok/i }).click();
  await section.locator('.publish-post-link', { hasText: 'TikTok' }).waitFor({ timeout: 10_000 });
  await page.waitForFunction(
    () => document.querySelectorAll('.publish-panel .publish-post-link').length >= 2,
    null,
    { timeout: 10_000 },
  );

  if (posts.length !== 2) throw new Error(`Expected 2 posts after cross-posting, got ${posts.length}.`);
  if (posts[1].accountId !== tiktokId || posts[1].clipId !== clipId) {
    throw new Error('The cross-post did not use the same clip and TikTok account.');
  }
  if (posts[1].details?.privacy !== 'public') {
    throw new Error('The TikTok post did not use the creator-info privacy choice.');
  }
  if ((await section.locator('.publish-error').count()) > 0) {
    throw new Error('Publish showed an error after the cross-post.');
  }
  if (pageErrors.length > 0) {
    throw new Error('The page reported errors.');
  }

  console.log('PASS: posted to YouTube, then cross-posted the same clip to TikTok.');
} catch (error) {
  const lines = [error instanceof Error ? error.message : String(error)];
  if (pageErrors.length > 0) {
    lines.push(`Page errors: ${pageErrors.slice(0, 3).join(' | ')}`);
  }
  if (serverLog.trim()) {
    lines.push(`Server log:\n${serverLog.trim().slice(-1200)}`);
  }
  console.error(lines.join('\n'));
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await stopServer();
}
