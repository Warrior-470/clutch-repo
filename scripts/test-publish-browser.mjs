/**
 * Browser regression test for the Publish panel.
 *
 * Covers upload failure, retry, progress, cancel, TikTok privacy states,
 * creator limits, ready-account caching, and cross-posting the same clip after
 * a first post.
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
  await page.addInitScript(() => {
    const originalOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
      this.__publishTestUpload =
        typeof url === 'string' && url.startsWith('/api/publish/clips?');
      return originalOpen.call(this, method, url, ...rest);
    };
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function send(body) {
      if (this.__publishTestUpload) window.__publishTestUploadXhr = this;
      return originalSend.call(this, body);
    };
  });

  const youtubeId = '11111111-1111-4111-8111-111111111111';
  const tiktokId = '33333333-3333-4333-8333-333333333333';
  const tiktokEmptyId = '44444444-4444-4444-8444-444444444444';
  const tiktokShortId = '55555555-5555-4555-8555-555555555555';
  const clipId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const exportBytes = 256 * 1024;
  const uploadedClip = {
    id: clipId,
    accountId: youtubeId,
    provider: 'youtube',
    title: 'The comeback starts here',
    fileName: 'clutch-clip-02.mp4',
    mimeType: 'video/mp4',
    sizeBytes: exportBytes,
    durationSeconds: 14,
    aspectRatio: '9:16',
    createdAt: 1,
  };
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
    {
      id: tiktokEmptyId,
      provider: 'tiktok',
      displayName: 'TT Empty',
      handle: '@empty',
      avatarUrl: null,
      expiresAt: null,
      connectedAt: 3,
    },
    {
      id: tiktokShortId,
      provider: 'tiktok',
      displayName: 'TT Short',
      handle: '@short',
      avatarUrl: null,
      expiresAt: null,
      connectedAt: 4,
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
      body: Buffer.alloc(exportBytes, 1),
    }),
  );
  await page.route(isPath('/api/publish/status'), (route) =>
    json(route, { enabled: true, providers }),
  );
  await page.route(isPath('/api/publish/accounts'), (route) =>
    json(route, { accounts }),
  );
  const limitsFor = (maxVideoPostDurationSec, flags = {}) => ({
    maxVideoPostDurationSec,
    commentDisabled: false,
    duetDisabled: false,
    stitchDisabled: false,
    ...flags,
  });
  let tiktokPrivacyRequests = 0;
  const tiktokPrivacyRequestsByAccount = new Map();
  let releaseTiktokPrivacy = () => {};
  const tiktokPrivacyGate = new Promise((resolve) => {
    releaseTiktokPrivacy = resolve;
  });
  await page.route(/^.*\/api\/publish\/accounts\/[^/]+\/privacy-options$/, async (route) => {
    const accountId = new URL(route.request().url()).pathname.split('/')[4];
    tiktokPrivacyRequestsByAccount.set(
      accountId,
      (tiktokPrivacyRequestsByAccount.get(accountId) ?? 0) + 1,
    );
    if (accountId === tiktokEmptyId) {
      return json(route, { privacyOptions: [], tiktokLimits: limitsFor(300) });
    }
    if (accountId === tiktokShortId) {
      return json(route, {
        privacyOptions: [
          { value: 'private', label: 'Private (default)' },
          { value: 'public', label: 'Public' },
        ],
        tiktokLimits: limitsFor(10, { commentDisabled: true }),
      });
    }
    if (accountId === tiktokId) {
      tiktokPrivacyRequests += 1;
      if (tiktokPrivacyRequests === 1) {
        return json(route, { error: 'TikTok privacy test failed. Try again.' }, 502);
      }
      if (tiktokPrivacyRequests === 2) {
        await tiktokPrivacyGate;
      }
      return json(route, {
        privacyOptions: [{ value: 'public', label: 'Public' }],
        tiktokLimits: limitsFor(300, { duetDisabled: true, stitchDisabled: true }),
      });
    }
    return json(route, { privacyOptions: [], tiktokLimits: limitsFor(300) });
  });
  await page.route(isPath('/api/publish/clips/recoverable'), (route) =>
    json(route, { clips: [] }),
  );
  await page.route(isPath('/api/publish/history'), (route) => json(route, { entries: [] }));
  let clipUploadRequests = 0;
  let releaseHeldUpload = () => {};
  const heldUploadGate = new Promise((resolve) => {
    releaseHeldUpload = resolve;
  });
  let markHeldUploadStarted = () => {};
  const heldUploadStarted = new Promise((resolve) => {
    markHeldUploadStarted = resolve;
  });
  await page.route(isPath('/api/publish/clips'), async (route) => {
    clipUploadRequests += 1;
    if (clipUploadRequests === 1) {
      await json(route, { error: 'The clip upload test failed. Try again.' }, 500);
      return;
    }
    if (clipUploadRequests === 2) {
      markHeldUploadStarted();
      await heldUploadGate;
      try {
        await json(route, { clip: uploadedClip }, 201);
      } catch {
        // The test cancels this request.
      }
      return;
    }
    await json(route, { clip: uploadedClip }, 201);
  });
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
  await section.getByRole('button', { name: 'Upload clip', exact: true }).click();
  await section.getByText('The clip upload test failed. Try again.').waitFor({ timeout: 10_000 });
  if ((await section.locator('.publish-error').count()) === 0) {
    throw new Error('Publish did not show the upload error.');
  }
  const retryUpload = section.getByRole('button', { name: 'Retry upload', exact: true });
  await retryUpload.waitFor({ timeout: 5_000 });
  await retryUpload.click();
  await heldUploadStarted;
  await section.getByRole('progressbar', { name: 'Clip upload progress' }).waitFor({
    timeout: 5_000,
  });
  await page.evaluate((total) => {
    const xhr = window.__publishTestUploadXhr;
    if (!xhr) throw new Error('No publish upload request was found.');
    xhr.upload.dispatchEvent(
      new ProgressEvent('progress', {
        lengthComputable: true,
        loaded: Math.round(total / 4),
        total,
      }),
    );
  }, exportBytes);
  await section.getByText('Uploading clip 25%').waitFor({ timeout: 5_000 });
  const cancelUpload = section.getByRole('button', { name: 'Cancel', exact: true });
  await cancelUpload.waitFor({ timeout: 5_000 });
  await cancelUpload.click();
  releaseHeldUpload();
  await section.getByText('Upload canceled.').waitFor({ timeout: 5_000 });
  if ((await section.getByRole('progressbar', { name: 'Clip upload progress' }).count()) > 0) {
    throw new Error('Publish kept the upload progress after Cancel.');
  }
  if ((await section.locator('.publish-error').count()) > 0) {
    throw new Error('Publish showed an error after Cancel.');
  }
  await section.getByRole('button', { name: 'Upload clip', exact: true }).click();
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

  const postButton = section.getByRole('button', { name: /Post to TikTok/i });
  const shortButton = section.getByRole('button', { name: /TT Short/ });
  await shortButton.click();
  await section.getByText('TikTok post details', { exact: false }).waitFor({ timeout: 5_000 });
  await section.getByText('Max video length: 10 seconds.').waitFor({ timeout: 5_000 });
  await section.getByText('Comments are disabled for this account.').waitFor({ timeout: 5_000 });
  await section
    .getByText(
      'This clip is too long for TikTok. This account allows up to 10 seconds. Export a shorter clip and try again.',
    )
    .waitFor({ timeout: 5_000 });
  await section.getByText('Shorten the clip for TikTok before posting.').waitFor({ timeout: 5_000 });
  if (!(await postButton.isDisabled())) {
    throw new Error('The TikTok post button is enabled for a clip that is too long.');
  }
  const shortRequestsAfterLoad = tiktokPrivacyRequestsByAccount.get(tiktokShortId) ?? 0;
  if (shortRequestsAfterLoad !== 1) {
    throw new Error(`Expected 1 TikTok privacy request for TT Short, got ${shortRequestsAfterLoad}.`);
  }

  const emptyButton = section.getByRole('button', { name: /TT Empty/ });
  await emptyButton.click();
  const shortCard = section.locator('.publish-target-card').filter({ hasText: 'TT Short' });
  const emptyCard = section.locator('.publish-target-card').filter({ hasText: 'TT Empty' });
  await emptyCard
    .getByText('TikTok does not offer a privacy level that Clutch supports for this account.')
    .waitFor({ timeout: 5_000 });
  if (tiktokPrivacyRequestsByAccount.get(tiktokShortId) !== shortRequestsAfterLoad) {
    throw new Error('Selecting a second TikTok account refetched the ready TikTok account.');
  }
  if (tiktokPrivacyRequestsByAccount.get(tiktokEmptyId) !== 1) {
    throw new Error('Selecting a second TikTok account did not load its own privacy options.');
  }
  if ((await shortCard.getByText('Checking TikTok privacy options…').count()) > 0) {
    throw new Error('Selecting a second TikTok account reset the ready TikTok account.');
  }
  await shortCard.getByText('Max video length: 10 seconds.').waitFor({ timeout: 1_000 });
  await shortCard
    .getByText(
      'This clip is too long for TikTok. This account allows up to 10 seconds. Export a shorter clip and try again.',
    )
    .waitFor({ timeout: 1_000 });
  if (!(await section.locator('.publish-upload-btn').isDisabled())) {
    throw new Error('The TikTok post button is enabled when a selected TikTok account cannot post.');
  }
  await shortButton.click();
  await emptyButton.click();
  await chooseTarget.waitFor({ timeout: 5_000 });

  await tiktokButton.click();
  await section.getByText('TikTok post details', { exact: false }).waitFor({ timeout: 5_000 });
  await section.getByText('TikTok privacy test failed. Try again.').waitFor({ timeout: 5_000 });
  if (!(await postButton.isDisabled())) {
    throw new Error('The TikTok post button is enabled after the privacy load failed.');
  }
  const retryPrivacy = section.getByRole('button', { name: 'Try again', exact: true });
  await retryPrivacy.waitFor({ timeout: 5_000 });
  await retryPrivacy.click();
  await section.getByText('Checking TikTok privacy options…').waitFor({ timeout: 5_000 });
  if (!(await postButton.isDisabled())) {
    throw new Error('The TikTok post button is enabled while privacy options load.');
  }
  releaseTiktokPrivacy();

  const tiktokPrivacy = section.locator('.publish-target-card .publish-select').first();
  await tiktokPrivacy.waitFor({ timeout: 5_000 });
  await section.getByText('Max video length: 5 minutes.').waitFor({ timeout: 5_000 });
  await section.getByText('Duets are disabled for this account.').waitFor({ timeout: 5_000 });
  await section.getByText('Stitches are disabled for this account.').waitFor({ timeout: 5_000 });
  if ((await tiktokPrivacy.inputValue()) !== '') {
    throw new Error('TikTok privacy was chosen before the user picked a level.');
  }
  const tiktokPrivacyLabels = (await tiktokPrivacy.locator('option').allTextContents()).map(
    (label) => label.trim(),
  );
  if (tiktokPrivacyLabels.join(', ') !== 'Choose privacy, Public') {
    throw new Error(`Unexpected TikTok privacy choices: ${tiktokPrivacyLabels.join(', ')}`);
  }
  await section
    .getByText('Choose a TikTok privacy level that this account allows.')
    .waitFor({ timeout: 5_000 });
  if (!(await postButton.isDisabled())) {
    throw new Error('The TikTok post button is enabled before the user chooses a privacy level.');
  }
  await tiktokPrivacy.selectOption('public');
  if ((await tiktokPrivacy.inputValue()) !== 'public') {
    throw new Error('TikTok privacy did not use the chosen creator-info level.');
  }
  if (await postButton.isDisabled()) {
    throw new Error('The TikTok post button stays disabled after the user chooses Public.');
  }
  await postButton.click();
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

  console.log(
    'PASS: retried, progressed, canceled, uploaded again, kept a ready TikTok account, checked TikTok limits, then posted to YouTube and TikTok.',
  );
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
