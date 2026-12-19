/**
 * Runs the deployed preview in headless Chromium.
 *
 * The page itself starts a live stream with auto-clip on. Then the check opens
 * the auto clip in the page's own preview player. It also compares the build
 * id in the deployed page with the local source, so a stale preview fails.
 */
import { chromium } from 'playwright';
import { chromiumLaunchEnv, ensureHostedBrowser } from './setup-hosted-browser.mjs';

function firstLine(error) {
  return String(error?.message || error).split('\n')[0];
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true, env: chromiumLaunchEnv() });
  } catch {
    // The browser or its Linux libraries are missing. Set them up and try again.
    await ensureHostedBrowser();
    try {
      return await chromium.launch({ headless: true, env: chromiumLaunchEnv() });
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
  if (twitchChannel) {
    await page.locator('#live-url').fill(twitchChannel);
  } else {
    await page.locator('.live-source-tabs button', { hasText: 'Stream URL' }).click();
    await page.locator('#live-url').fill(liveUrl);
  }
  await page.locator('.live-modal .live-window button', { hasText: `${windowSeconds}s` }).first().click();
  const autoSwitch = page.locator('.live-modal [role="switch"]');
  if ((await autoSwitch.getAttribute('aria-checked')) !== 'true') await autoSwitch.click();
  if ((await autoSwitch.getAttribute('aria-checked')) !== 'true') {
    throw new Error('The auto-clip switch is off in the live dialog.');
  }
  await page.locator('.live-form button[type="submit"]').click();
}

async function waitForAutoClip(page, timeoutMs, pageErrors, failedAssets) {
  let state = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pageErrors.length > 0 || failedAssets.length > 0) {
      throw new Error(
        `Deployed page reported errors: ${[...pageErrors, ...failedAssets].slice(0, 3).join(' | ')}`,
      );
    }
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
  const clip = await page.evaluate(async () => {
    const video = [...document.querySelectorAll('video')].find((item) =>
      (item.currentSrc || item.src || '').startsWith('blob:'),
    );
    if (!video) return null;
    const audioBytes =
      typeof video.webkitAudioDecodedByteCount === 'number'
        ? video.webkitAudioDecodedByteCount
        : null;
    const hasAudio = typeof video.mozHasAudio === 'boolean' ? video.mozHasAudio : null;
    const start = video.currentTime;
    video.muted = true;
    let played = false;
    try {
      await video.play();
      await new Promise((resolve) => setTimeout(resolve, 500));
      played = video.currentTime > start + 0.05;
    } catch {
      played = false;
    }
    video.pause();
    return {
      width: video.videoWidth,
      height: video.videoHeight,
      duration: Number(video.duration.toFixed(1)),
      audioDecoded: audioBytes !== null ? audioBytes > 0 : hasAudio === true,
      played,
    };
  });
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
}) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    // The browser check covers auto-clip and playback. Transcription has its
    // own hosted check, so do not spend its rate limit or fail on a 429 here.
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
    const pageErrors = [];
    const failedAssets = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(message.text());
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
    await startLiveInPage(page, { liveUrl, twitchChannel, windowSeconds });
    await waitForAutoClip(page, timeoutMs, pageErrors, failedAssets);
    const clip = await expectPreviewClip(page);
    if (pageErrors.length > 0 || failedAssets.length > 0) {
      throw new Error(
        `Deployed page reported errors: ${[...pageErrors, ...failedAssets].slice(0, 3).join(' | ')}`,
      );
    }
    return `build ${buildId}, ${clip.width}x${clip.height}, ${clip.duration}s clip in the deployed page, audio and video play`;
  } finally {
    await browser.close().catch(() => {});
  }
}
