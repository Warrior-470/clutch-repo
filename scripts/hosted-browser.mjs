/**
 * Runs the deployed preview in headless Chromium.
 *
 * The page itself starts a live stream with auto-clip on. Then the check opens
 * the auto clip in the page's own preview player. It also reads the saved clip
 * from IndexedDB and checks the MP4 layout, duration, and visible frames. It
 * compares the build id in the deployed page with the local source, so a stale
 * preview fails.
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

function readMp4Boxes(bytes, start, end) {
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = Number(bytes.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) {
      throw new Error(`Saved clip MP4 box ${type} has an invalid size.`);
    }
    boxes.push({ type, start: offset, bodyStart: offset + header, end: offset + size });
    offset += size;
  }
  if (offset !== end) throw new Error('Saved clip MP4 has trailing or truncated box data.');
  return boxes;
}

function readMvhdDuration(bytes, box) {
  const version = bytes[box.bodyStart];
  const timescale = bytes.readUInt32BE(box.bodyStart + (version === 1 ? 20 : 12));
  const duration =
    version === 1
      ? Number(bytes.readBigUInt64BE(box.bodyStart + 24))
      : bytes.readUInt32BE(box.bodyStart + 16);
  return { timescale, duration, seconds: timescale > 0 ? duration / timescale : Number.NaN };
}

function readTkhdDuration(bytes, box) {
  const version = bytes[box.bodyStart];
  return version === 1
    ? Number(bytes.readBigUInt64BE(box.bodyStart + 28))
    : bytes.readUInt32BE(box.bodyStart + 20);
}

function readMdhdDuration(bytes, box) {
  const version = bytes[box.bodyStart];
  const timescale = bytes.readUInt32BE(box.bodyStart + (version === 1 ? 20 : 12));
  const duration =
    version === 1
      ? Number(bytes.readBigUInt64BE(box.bodyStart + 24))
      : bytes.readUInt32BE(box.bodyStart + 16);
  return { timescale, duration, seconds: timescale > 0 ? duration / timescale : Number.NaN };
}

/**
 * Checks that a saved clip is a normal progressive MP4 with a real duration.
 * Fragmented files with 24-hour headers and black clips fail this check.
 */
export function validateProgressiveMp4(input, expectedSeconds) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const topLevel = readMp4Boxes(bytes, 0, bytes.length);
  const types = topLevel.map((box) => box.type);
  const layoutBoxes = topLevel.filter((box) => box.type !== 'free' && box.type !== 'skip');
  const layoutTypes = layoutBoxes.map((box) => box.type);
  if (layoutTypes.join(',') !== 'ftyp,moov,mdat') {
    throw new Error(
      `Saved clip is not a progressive MP4: top-level boxes are ${types.join(', ') || 'none'}; expected ftyp, moov, mdat with moov before mdat.`,
    );
  }
  const moov = layoutBoxes[1];
  const mdat = layoutBoxes[2];
  if (mdat.end - mdat.bodyStart <= 0) throw new Error('Saved clip has an empty mdat box.');
  const moovChildren = readMp4Boxes(bytes, moov.bodyStart, moov.end);
  if (moovChildren.some((box) => box.type === 'mvex')) {
    throw new Error('Saved clip is fragmented MP4: moov contains mvex.');
  }
  const mvhd = moovChildren.find((box) => box.type === 'mvhd');
  if (!mvhd) throw new Error('Saved clip has no movie header (mvhd).');
  const movie = readMvhdDuration(bytes, mvhd);
  if (!Number.isFinite(movie.seconds) || movie.timescale <= 0) {
    throw new Error('Saved clip has an invalid movie duration.');
  }
  const minSeconds = Math.max(1, expectedSeconds - 1);
  const maxSeconds = expectedSeconds + 3;
  if (movie.seconds < minSeconds || movie.seconds > maxSeconds) {
    throw new Error(
      `Saved clip duration is ${movie.seconds.toFixed(3)}s; expected ${minSeconds}-${maxSeconds}s for a ${expectedSeconds}s window.`,
    );
  }
  const tracks = moovChildren.filter((box) => box.type === 'trak');
  if (tracks.length === 0) throw new Error('Saved clip has no tracks.');
  for (const trak of tracks) {
    const trakChildren = readMp4Boxes(bytes, trak.bodyStart, trak.end);
    const tkhd = trakChildren.find((box) => box.type === 'tkhd');
    if (!tkhd) throw new Error('Saved clip track has no tkhd header.');
    const tkhdSeconds = readTkhdDuration(bytes, tkhd) / movie.timescale;
    if (!Number.isFinite(tkhdSeconds) || tkhdSeconds < minSeconds || tkhdSeconds > maxSeconds) {
      throw new Error(
        `Saved clip track header duration is ${tkhdSeconds.toFixed(3)}s; expected ${minSeconds}-${maxSeconds}s.`,
      );
    }
    const mdia = trakChildren.find((box) => box.type === 'mdia');
    const mdiaChildren = mdia ? readMp4Boxes(bytes, mdia.bodyStart, mdia.end) : [];
    const mdhd = mdiaChildren.find((box) => box.type === 'mdhd');
    if (!mdhd) throw new Error('Saved clip track has no media header (mdhd).');
    const media = readMdhdDuration(bytes, mdhd);
    if (
      !Number.isFinite(media.seconds) ||
      media.timescale <= 0 ||
      media.seconds < minSeconds ||
      media.seconds > maxSeconds
    ) {
      throw new Error(
        `Saved clip media duration is ${media.seconds.toFixed(3)}s; expected ${minSeconds}-${maxSeconds}s.`,
      );
    }
    const minf = mdiaChildren.find((box) => box.type === 'minf');
    const minfChildren = minf ? readMp4Boxes(bytes, minf.bodyStart, minf.end) : [];
    const stbl = minfChildren.find((box) => box.type === 'stbl');
    if (!stbl) throw new Error('Saved clip track has no sample table.');
    const stblTypes = new Set(
      readMp4Boxes(bytes, stbl.bodyStart, stbl.end).map((box) => box.type),
    );
    for (const required of ['stsd', 'stts', 'stsc', 'stsz']) {
      if (!stblTypes.has(required)) {
        throw new Error(`Saved clip sample table is missing ${required}.`);
      }
    }
    if (!stblTypes.has('stco') && !stblTypes.has('co64')) {
      throw new Error('Saved clip sample table is missing chunk offsets.');
    }
  }
  return { durationSeconds: movie.seconds, boxes: layoutTypes, tracks: tracks.length };
}

async function readSavedHostedClip(page) {
  const saved = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('clutch-hosted-clips', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open saved clips.'));
    });
    try {
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction('clips', 'readonly');
        const request = tx.objectStore('clips').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Could not read saved clips.'));
      });
      const latest = records
        .filter((record) => record && record.blob instanceof Blob)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
      if (!latest) throw new Error('No saved hosted clip was found in IndexedDB.');
      const bytes = new Uint8Array(await latest.blob.arrayBuffer());
      let binary = '';
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode(...bytes.subarray(i, i + step));
      }
      return {
        title: latest.title || '',
        duration: latest.duration,
        size: latest.blob.size,
        createdAt: latest.createdAt,
        base64: btoa(binary),
      };
    } finally {
      db.close();
    }
  });
  const bytes = Buffer.from(saved.base64, 'base64');
  delete saved.base64;
  return { ...saved, bytes };
}

async function sampleSavedClipFrames(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('clutch-hosted-clips', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open saved clips.'));
    });
    try {
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction('clips', 'readonly');
        const request = tx.objectStore('clips').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Could not read saved clips.'));
      });
      const latest = records
        .filter((record) => record && record.blob instanceof Blob)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
      if (!latest) throw new Error('No saved hosted clip was found in IndexedDB.');
      const url = URL.createObjectURL(latest.blob);
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.style.cssText =
        'position:fixed;left:-9999px;top:0;width:160px;height:90px;opacity:0;pointer-events:none';
      document.body.appendChild(video);
      try {
        video.src = url;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Saved clip video metadata timed out.')),
            10000,
          );
          video.onloadedmetadata = () => {
            clearTimeout(timer);
            resolve();
          };
          video.onerror = () => {
            clearTimeout(timer);
            reject(new Error('Saved clip video failed to load in the browser.'));
          };
        });
        const duration = video.duration;
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 90;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('Could not create a canvas to check saved clip frames.');
        const frames = [];
        for (const fraction of [0.1, 0.3, 0.5, 0.7, 0.9]) {
          const target = Math.min(
            Math.max(0.05, duration * fraction),
            Math.max(0.05, duration - 0.1),
          );
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              video.removeEventListener('seeked', finish);
              resolve();
            };
            video.addEventListener('seeked', finish);
            video.currentTime = target;
            setTimeout(finish, 3000);
          });
          await new Promise((resolve) => setTimeout(resolve, 80));
          if (video.readyState < 2) {
            throw new Error('Saved clip video did not decode a frame.');
          }
          ctx.drawImage(video, 0, 0, 160, 90);
          const pixels = ctx.getImageData(0, 0, 160, 90).data;
          let sum = 0;
          let nonBlack = 0;
          let count = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            const luminance = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
            sum += luminance;
            if (luminance > 8) nonBlack += 1;
            count += 1;
          }
          frames.push({
            time: Number(target.toFixed(2)),
            average: Number((sum / count).toFixed(1)),
            nonBlackPercent: Number(((nonBlack / count) * 100).toFixed(1)),
          });
        }
        return { duration, frames };
      } finally {
        video.pause();
        video.removeAttribute('src');
        video.load();
        video.remove();
        URL.revokeObjectURL(url);
      }
    } finally {
      db.close();
    }
  });
}

export async function expectSavedClipMp4(page, expectedSeconds) {
  const saved = await readSavedHostedClip(page);
  const layout = validateProgressiveMp4(saved.bytes, expectedSeconds);
  const sampled = await sampleSavedClipFrames(page);
  const minSeconds = Math.max(1, expectedSeconds - 1);
  const maxSeconds = expectedSeconds + 3;
  if (
    !Number.isFinite(sampled.duration) ||
    sampled.duration < minSeconds ||
    sampled.duration > maxSeconds
  ) {
    throw new Error(
      `Saved clip browser duration is ${Number.isFinite(sampled.duration) ? sampled.duration.toFixed(3) : sampled.duration}s; expected ${minSeconds}-${maxSeconds}s.`,
    );
  }
  const visibleFrames = sampled.frames.filter(
    (frame) => frame.average >= 8 && frame.nonBlackPercent >= 5,
  );
  if (visibleFrames.length < 3) {
    throw new Error(
      `Saved clip looks black: ${visibleFrames.length}/${sampled.frames.length} sampled frames have visible picture (${sampled.frames
        .map((frame) => `${frame.time}s avg ${frame.average}`)
        .join(', ')}).`,
    );
  }
  return `${layout.boxes.join('/')}, ${layout.durationSeconds.toFixed(3)}s, ${visibleFrames.length}/${sampled.frames.length} visible frames`;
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
    const savedClip = await expectSavedClipMp4(page, windowSeconds);
    assertNoPageErrors(pageErrors, failedAssets);
    return `build ${buildId}, repeat load ${repeatStatic.length} static assets from cache and demo video reused with 0 requests, no health request, ${clip.width}x${clip.height}, ${clip.duration}s clip in the deployed page, audio and video play, saved MP4 ${savedClip}`;
  } finally {
    onPreviewRequests({
      total: previewRequestIds.size,
      cached: previewCachedIds.size,
    });
    await browser.close().catch(() => {});
  }
}
