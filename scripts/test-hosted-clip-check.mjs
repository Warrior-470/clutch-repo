/**
 * Regression test for the hosted auto-clip MP4 check.
 *
 * Builds a valid 15-second all-black progressive MP4, inserts it as the newest
 * saved hosted clip, and expects the real hosted check to reject it because
 * the sampled frames have no visible picture.
 *
 * Run: node scripts/test-hosted-clip-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureHostedBrowser, launchHeadlessChromium } from './setup-hosted-browser.mjs';
import { expectSavedClipMp4, validateProgressiveMp4 } from './hosted-browser.mjs';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
if (!ffmpeg) throw new Error('FFmpeg is not available.');

const workDir = mkdtempSync(path.join(os.tmpdir(), 'clutch-black-clip-'));
const blackPath = path.join(workDir, 'black.mp4');
let server = null;
let browser = null;

try {
  const created = spawnSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=160x90:r=10:d=15',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t',
      '15',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'baseline',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-movflags',
      '+faststart',
      '-shortest',
      blackPath,
    ],
    { encoding: 'utf8' },
  );
  if (created.status !== 0) {
    throw new Error(`FFmpeg could not make the black test clip: ${created.stderr.trim()}`);
  }
  const bytes = readFileSync(blackPath);
  const layout = validateProgressiveMp4(bytes, 15);
  console.log(
    `Fixture: progressive MP4 ${layout.boxes.join('/')}, ${layout.durationSeconds.toFixed(3)}s`,
  );

  try {
    browser = await launchHeadlessChromium();
  } catch {
    await ensureHostedBrowser({ log: () => {} });
    browser = await launchHeadlessChromium();
  }

  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>Hosted clip check test</title>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no port.');
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: 'load' });
  await page.evaluate(async (base64) => {
    const binary = atob(base64);
    const clipBytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) clipBytes[i] = binary.charCodeAt(i);
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('clutch-hosted-clips', 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains('clips')) {
          database.createObjectStore('clips', { keyPath: 'uploadId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('clips', 'readwrite');
        tx.objectStore('clips').put({
          uploadId: 'black-regression-test',
          title: 'Black regression test clip',
          duration: 15,
          blob: new Blob([clipBytes], { type: 'video/mp4' }),
          analysis: { moments: [] },
          sessionId: 'test-session',
          sessionTitle: 'test',
          manual: false,
          createdAt: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, bytes.toString('base64'));

  let failure = null;
  try {
    await expectSavedClipMp4(page, 15);
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }
  if (!failure) {
    throw new Error('The hosted clip check accepted an all-black progressive MP4.');
  }
  if (!/looks black/i.test(failure.message)) {
    throw new Error(`The hosted clip check failed for the wrong reason: ${failure.message}`);
  }
  console.log(`PASS: ${failure.message}`);
} finally {
  await browser?.close().catch(() => {});
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
  rmSync(workDir, { recursive: true, force: true });
}
