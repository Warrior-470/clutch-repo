/**
 * Runs the deployed preview in headless Chromium.
 *
 * The page itself starts a live stream with auto-clip on. Then the check opens
 * the auto clip in the page's own preview player. It also compares the build
 * id in the deployed page with the local source, so a stale preview fails.
 */
import { ensureHostedBrowser, launchHeadlessChromium } from './setup-hosted-browser.mjs';

function firstLine(error) {
  return String(error?.message || error).split('\n')[0];
}

function assertNoPageErrors(pageErrors, failedAssets) {
  if (pageErrors.length === 0 && failedAssets.length === 0) return;
  throw new Error(
    `Deployed page reported errors: ${[...pageErrors, ...failedAssets].slice(0, 3).join(' | ')}`,
  );
}

async function launchBrowser() {
  try {
    return await launchHeadlessChromium();
  } catch {
    // The browser or its Linux libraries are missing. Set them up and try again.
    await ensureHostedBrowser();
    try {
      return await launchHeadlessChromium();
    } catch (error) {
      throw new Error(`Chromium could not start after browser setup. ${firstLine(error)}`);
    }
  }
}

async function startLiveInPage(page, { liveUrl, twitchChannel, windowSeconds }) {
  const openButton = page.locator('button[aria-label="Go live"]');
  const urlInput = page.locator('#live-url');
  await openButton.waitFor({ state: 'visible', timeout: 15_000 });
  await openButton.click({ timeout: 10_000 });
  try {
    await urlInput.waitFor({ state: 'visible', timeout: 5_000 });
  } catch {
    // A click before hydration can be lost. Try once more after the page is ready.
    await openButton.click({ timeout: 10_000 });
    await urlInput.waitFor({ state: 'visible', timeout: 10_000 });
  }
  const sourceTab = twitchChannel ? 'Twitch channel' : 'Stream URL';
  await page.locator('.live-source-tabs button', { hasText: sourceTab }).click();
  await urlInput.fill(twitchChannel || liveUrl);
  await page.locator('.live-modal .live-window button', { hasText: `${windowSeconds}s` }).first().click();
  const autoSwitch = page.locator('.live-modal [role="switch"]');
  if ((await autoSwitch.getAttribute('aria-checked')) !== 'true') {
    await autoSwitch.click();
    if ((await autoSwitch.getAttribute('aria-checked')) !== 'true') {
      throw new Error('The auto-clip switch is off in the live dialog.');
    }
  }
  await page.locator('.live-form button[type="submit"]').click();
}

async function waitForAutoClip(page, timeoutMs, pageErrors, failedAssets) {
  let state = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    assertNoPageErrors(pageErrors, failedAssets);
    state = await page.evaluate(() => {
      const bar = document.querySelector('.live-bar');
      return {
        error: document.querySelector('.live-error')?.textContent?.trim() || '',
        label: bar?.querySelector('.live-state')?.textContent?.trim() || '',
        copy: bar?.querySelector('.live-bar-copy')?.textContent?.trim() || '',
        chips: document.querySelectorAll('.live-bar .auto-clip-chip').length,
      };
    });
    if (state.error) throw new Error(`Live start failed: ${state.error}`);
    if (state.label === 'Offline' || state.label === 'Stream ended') {
      throw new Error(`Live stream ${state.label.toLowerCase()}: ${state.copy}`);
    }
    if (state.chips > 0) return;
    await page.waitForTimeout(500);
  }
  throw new Error(
    `Timed out waiting for the deployed page to cut an auto clip (${state?.label || 'no live bar'}: ${state?.copy || 'no status'}).`,
  );
}

async function expectPreviewClip(page) {
  await page.locator('.live-bar .auto-clip-chip').first().click();
  try {
    await page.waitForFunction(
      () => {
        const video = [...document.querySelectorAll('video')].find((item) =>
          (item.currentSrc || item.src || '').startsWith('blob:'),
        );
        return Boolean(
          video &&
            video.readyState >= 2 &&
            video.videoWidth > 0 &&
            video.videoHeight > 0 &&
            Number.isFinite(video.duration) &&
            video.duration > 0,
        );
      },
      null,
      { timeout: 20_000 },
    );
  } catch {
    throw new Error('The auto clip preview video did not load in the deployed page.');
  }
  const startTime = await page.evaluate(() => {
    const video = [...document.querySelectorAll('video')].find((item) =>
      (item.currentSrc || item.src || '').startsWith('blob:'),
    );
    return video ? video.currentTime : 0;
  });
  await page.locator('.phone-play').click({ timeout: 10_000 });
  let played = true;
  try {
    await page.waitForFunction(
      (start) => {
        const video = [...document.querySelectorAll('video')].find((item) =>
          (item.currentSrc || item.src || '').startsWith('blob:'),
        );
        return Boolean(video && video.currentTime > start + 0.05);
      },
      startTime,
      { timeout: 5000 },
    );
  } catch {
    played = false;
  }
  const clip = await page.evaluate((didPlay) => {
    const video = [...document.querySelectorAll('video')].find((item) =>
      (item.currentSrc || item.src || '').startsWith('blob:'),
    );
    if (!video) return null;
    video.pause();
    return {
      width: video.videoWidth,
      height: video.videoHeight,
      duration: Number(video.duration.toFixed(1)),
      audioDecoded: video.webkitAudioDecodedByteCount > 0,
      played: didPlay,
    };
  }, played);
  if (!clip) throw new Error('The auto clip preview video did not load in the deployed page.');
  if (!clip.audioDecoded) throw new Error('The auto clip preview has no decoded audio in the browser.');
  if (!clip.played) throw new Error('The auto clip preview did not play in the browser.');
  return clip;
}

export async function checkHostedBrowserPage({
  baseUrl,
  buildId,
  liveUrl,
  twitchChannel = '',
  windowSeconds = 15,
  timeoutMs = 60_000,
  onPreviewRequests = () => {},
}) {
  const browser = await launchBrowser();
  const previewRequestIds = new Set();
  const previewCachedIds = new Set();
  try {
    const previewOrigin = new URL(baseUrl).origin;
    const isPreviewUrl = (raw) => {
      try {
        return new URL(raw).origin === previewOrigin;
      } catch {
        return false;
      }
    };
    const page = await browser.newPage();
    const pageErrors = [];
    const failedAssets = [];
    const browserRequests = [];
    const cachedUrls = new Set();
    const requestUrls = new Map();
    const servedFromCacheIds = new Set();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      requestUrls.set(requestId, request.url);
      if (isPreviewUrl(request.url)) previewRequestIds.add(requestId);
    });
    cdp.on('Network.requestServedFromCache', ({ requestId }) => {
      servedFromCacheIds.add(requestId);
      const url = requestUrls.get(requestId);
      if (url) cachedUrls.add(url);
      if (isPreviewUrl(url || '')) previewCachedIds.add(requestId);
    });
    cdp.on('Network.responseReceived', ({ requestId, response }) => {
      requestUrls.set(requestId, response.url);
      if (isPreviewUrl(response.url)) previewRequestIds.add(requestId);
      if (
        response.fromDiskCache ||
        response.fromPrefetchCache ||
        response.fromServiceWorker ||
        servedFromCacheIds.has(requestId)
      ) {
        cachedUrls.add(response.url);
        if (isPreviewUrl(response.url)) previewCachedIds.add(requestId);
      }
    });
    page.on('request', (request) => {
      if (!request.url().startsWith('http')) return;
      browserRequests.push(new URL(request.url()));
    });
    const isTwitchHost = (rawUrl) => {
      try {
        return /(^|\.)(ttvnw\.net|twitch\.tv|jtvnw\.net|twitchcdn\.net)$/i.test(
          new URL(rawUrl).hostname,
        );
      } catch {
        return false;
      }
    };
    page.on('pageerror', (error) => {
      // Cross-origin Twitch embed frames can throw a stackless keyboard-lock error.
      if (
        !error.stack &&
        /getLayoutMap\(\) must be called from a top-level browsing context/i.test(error.message)
      ) {
        return;
      }
      pageErrors.push(error.message);
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      // Twitch may block direct browser fetches. The page falls back to the relay.
      // The Twitch embed frame can also log its own browser policy errors.
      if (isTwitchHost(message.location().url)) return;
      if (/CORS policy/i.test(text) && /(ttvnw\.net|twitch\.tv|jtvnw\.net)/i.test(text)) return;
      pageErrors.push(text);
    });
    page.on('response', (response) => {
      const url = response.url();
      if (
        response.status() >= 400 &&
        (url.startsWith(`${baseUrl}/_next/static/`) || url === `${baseUrl}/`)
      ) {
        failedAssets.push(`${response.status()} ${url.slice(baseUrl.length) || '/'}`);
      }
    });
    page.on('requestfailed', (request) => {
      const type = request.resourceType();
      if (
        request.url().startsWith(baseUrl) &&
        (type === 'script' || type === 'stylesheet' || type === 'document')
      ) {
        failedAssets.push(`failed ${request.url().slice(baseUrl.length)}`);
      }
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'load', timeout: 30_000 });
    const deployedBuild = await page.evaluate(
      () => document.querySelector('.app')?.getAttribute('data-clutch-build') ?? null,
    );
    if (deployedBuild !== buildId) {
      throw new Error(
        `The deployed preview is stale: page build ${deployedBuild || 'missing'}, local source ${buildId}. Deploy the preview again.`,
      );
    }
    const healthPath = '/api/health';
    const initialHealth = browserRequests.filter((url) => url.pathname === healthPath).length;
    if (initialHealth > 0) {
      throw new Error(`The deployed page made ${initialHealth} health request${initialHealth === 1 ? '' : 's'} on first load.`);
    }
    // Let the first load finish writing cache entries before the repeat load.
    await page.waitForTimeout(500);
    const beforeReload = browserRequests.length;
    await page.reload({ waitUntil: 'load', timeout: 30_000 });
    const reloadedBuild = await page.evaluate(
      () => document.querySelector('.app')?.getAttribute('data-clutch-build') ?? null,
    );
    if (reloadedBuild !== buildId) {
      throw new Error(
        `The deployed preview changed on repeat load: page build ${reloadedBuild || 'missing'}, local source ${buildId}.`,
      );
    }
    const demoVideoPath = '/demo/stream.mp4';
    const firstDemoRequests = browserRequests
      .slice(0, beforeReload)
      .filter((url) => url.pathname === demoVideoPath).length;
    if (firstDemoRequests !== 1) {
      throw new Error(
        `The first page load made ${firstDemoRequests} demo video requests instead of one.`,
      );
    }
    await page.waitForTimeout(500);
    const repeatRequests = browserRequests.slice(beforeReload);
    const reloadHealth = repeatRequests.filter((url) => url.pathname === healthPath).length;
    if (reloadHealth > 0) {
      throw new Error(`The deployed page made ${reloadHealth} health request${reloadHealth === 1 ? '' : 's'} on repeat load.`);
    }
    const repeatDemoRequests = repeatRequests.filter((url) => url.pathname === demoVideoPath).length;
    if (repeatDemoRequests > 0) {
      throw new Error(
        `The repeat page load requested the demo video ${repeatDemoRequests} time${repeatDemoRequests === 1 ? '' : 's'} instead of using the cache.`,
      );
    }
    try {
      await page.waitForFunction(
        () => {
          const video = document.querySelector('.phone-video-fg');
          return Boolean(
            video &&
              (video.currentSrc || video.src || '').startsWith('blob:') &&
              video.readyState >= 2 &&
              video.videoWidth > 0,
          );
        },
        null,
        { timeout: 15_000 },
      );
    } catch {
      throw new Error('The repeat page load did not show the cached demo video.');
    }
    const isStaticAsset = (url) =>
      url.pathname.startsWith('/_next/static/') ||
      url.pathname.startsWith('/fonts/') ||
      url.pathname.startsWith('/demo/');
    const repeatStatic = [
      ...new Map(
        repeatRequests
          .filter(isStaticAsset)
          .map((url) => [url.href, url]),
      ).values(),
    ];
    if (repeatStatic.length === 0) {
      throw new Error('The repeat page load made no static asset requests to verify the cache.');
    }
    let uncached = repeatStatic.filter((url) => !cachedUrls.has(url.href));
    const cacheDeadline = Date.now() + 3000;
    while (uncached.length > 0 && Date.now() < cacheDeadline) {
      await page.waitForTimeout(100);
      uncached = repeatStatic.filter((url) => !cachedUrls.has(url.href));
    }
    if (uncached.length > 0) {
      throw new Error(
        `The repeat page load did not serve all static assets from cache: ${uncached
          .slice(0, 3)
          .map((url) => url.pathname)
          .join(', ')}`,
      );
    }
    // The browser check covers auto-clip and playback. Transcription has its
    // own hosted check, so do not spend its rate limit or fail on a 429 here.
    // Set this route after the repeat-load check: request interception turns
    // off Chromium's HTTP cache for the page.
    await page.route('**/api/transcribe', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          words: [],
          configured: false,
          notice: 'Speech-to-text is skipped in the browser smoke check.',
        }),
      }),
    );
    await startLiveInPage(page, { liveUrl, twitchChannel, windowSeconds });
    await waitForAutoClip(page, timeoutMs, pageErrors, failedAssets);
    const clip = await expectPreviewClip(page);
    assertNoPageErrors(pageErrors, failedAssets);
    return `build ${buildId}, repeat load ${repeatStatic.length} static assets from cache and demo video reused with 0 requests, no health request, ${clip.width}x${clip.height}, ${clip.duration}s clip in the deployed page, audio and video play`;
  } finally {
    onPreviewRequests({
      total: previewRequestIds.size,
      cached: previewCachedIds.size,
    });
    await browser.close().catch(() => {});
  }
}
