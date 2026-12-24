/**
 * Local live speech test for Clutch captions.
 *
 * Serves a looping local HLS stream with clear English speech over the demo
 * video. The speech fixture is scripts/fixtures/live-speech.mp3 (edge-tts voice
 * en-US-AriaNeural, about 70 seconds of continuous speech).
 *
 * Usage:
 *   node scripts/live-speech-test.mjs stream   Keep the speech stream running on port 3142.
 *   node scripts/live-speech-test.mjs check    Cut one live clip and one auto clip, analyze both,
 *                                              and check that both have transcripts and caption cues.
 *
 * The check needs the local Clutch server to have DEEPGRAM_API_KEY set.
 * Env overrides: CLUTCH_URL (default http://127.0.0.1:3000), LIVE_TEST_PORT (default 3142).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const speechPath = path.join(root, 'scripts', 'fixtures', 'live-speech.mp3');
const videoPath = path.join(root, 'public', 'demo', 'stream.mp4');

const baseUrl = (process.env.CLUTCH_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const port = Number(process.env.LIVE_TEST_PORT || 3142);
const streamUrl = `http://127.0.0.1:${port}/live.m3u8`;
const hlsDir = path.join(root, '.data', 'live-test', `hls-${port}`);
const windowSeconds = 15;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

async function playlistReady() {
  try {
    const response = await fetch(streamUrl, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
    if (!response.ok) return false;
    const text = await response.text();
    return text.includes('#EXTM3U') && /\.ts\b/.test(text);
  } catch {
    return false;
  }
}

function serveHls() {
  return createServer(async (req, res) => {
    const name = new URL(req.url || '/', 'http://127.0.0.1').pathname.slice(1);
    if (req.method !== 'GET' || !/^[\w-]+\.(m3u8|ts)$/.test(name)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const data = await readFile(path.join(hlsDir, name));
      res.writeHead(200, {
        'Content-Type': name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
}

/** Starts FFmpeg and the local HLS file server. Returns a stop function. */
async function startSpeechStream() {
  if (!existsSync(speechPath)) throw new Error(`Speech fixture is missing: ${speechPath}`);
  if (!existsSync(videoPath)) throw new Error(`Demo video is missing: ${videoPath}`);

  const server = serveHls();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  let child = null;
  let stderrTail = '';
  let exited = false;
  let exitInfo = '';

  const killChild = () => {
    if (!child || exited) return;
    try {
      child.kill('SIGKILL');
    } catch {
      // The process already stopped.
    }
  };

  const stop = async () => {
    if (child && !exited) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1200);
        timer.unref();
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        child.once('exit', done);
        child.once('error', done);
        killChild();
      });
    }
    process.off('exit', killChild);
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };

  try {
    rmSync(hlsDir, { recursive: true, force: true });
    mkdirSync(hlsDir, { recursive: true });

    child = spawn(
      ffmpeg,
      [
        '-hide_banner', '-loglevel', 'warning',
        '-re', '-stream_loop', '-1', '-i', videoPath,
        '-re', '-stream_loop', '-1', '-i', speechPath,
        '-map', '0:v:0', '-map', '1:a:0',
        '-vf', 'scale=960:540:flags=bilinear',
        '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
        '-pix_fmt', 'yuv420p', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
        '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '10',
        '-hls_flags', 'delete_segments+omit_endlist',
        '-hls_segment_filename', path.join(hlsDir, 'seg-%05d.ts'),
        path.join(hlsDir, 'live.m3u8'),
      ],
      { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    process.once('exit', killChild);
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });
    child.on('exit', (code, signal) => {
      exited = true;
      exitInfo = `code ${code ?? signal}`;
    });
    child.on('error', (error) => {
      exited = true;
      exitInfo = error.message;
    });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await playlistReady()) return { stop, child, getLog: () => stderrTail.trim() };
      if (exited) break;
      await sleep(500);
    }
    const log = stderrTail.trim();
    throw new Error(
      `${exited ? `The speech stream stopped early (${exitInfo}).` : 'The speech stream did not become ready.'}${log ? `\n${log}` : ''}`,
    );
  } catch (error) {
    await stop();
    throw error;
  }
}

async function ensureSpeechStream() {
  if (await playlistReady()) {
    console.log(`Speech stream: ${streamUrl} (already running)`);
    return null;
  }
  const stream = await startSpeechStream();
  console.log(`Speech stream: ${streamUrl} (started for this check)`);
  return stream;
}

async function api(pathname, options = {}, timeoutMs = 60_000) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), Origin: baseUrl },
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, ok: response.ok, body, text };
}

function clipSummary(analysis) {
  const moments = Array.isArray(analysis.moments) ? analysis.moments : [];
  const cues = moments.flatMap((moment) => (Array.isArray(moment.cues) ? moment.cues : []));
  const sample = cues
    .slice(0, 2)
    .map((cue) => (Array.isArray(cue.words) ? cue.words.join(' ') : ''))
    .filter(Boolean)
    .join(' / ');
  const title = moments[0]?.title || '';
  return { moments: moments.length, cues: cues.length, title, sample };
}

function inspectClip(label, clip, analysis) {
  const notice = typeof analysis.notice === 'string' ? analysis.notice : '';
  if (/Speech-to-text is not connected/i.test(notice)) {
    return { state: 'no-key', notice };
  }

  const problems = [];
  if (/Captions are off:/i.test(notice)) problems.push(notice);
  if (analysis.transcript !== true) problems.push('transcript is false');
  if (analysis.evenSplit !== false) problems.push('evenSplit is true');
  if (!Array.isArray(analysis.moments) || analysis.moments.length === 0) {
    problems.push('no moments');
  } else {
    analysis.moments.forEach((moment, index) => {
      if (!Array.isArray(moment.cues) || moment.cues.length === 0) {
        problems.push(`moment ${index + 1} has no caption cues`);
      }
      if (!moment.title || !String(moment.title).trim()) {
        problems.push(`moment ${index + 1} has no title`);
      }
      if (!(Number(moment.end) > Number(moment.start))) {
        problems.push(`moment ${index + 1} has bad times`);
      }
      for (const cue of moment.cues || []) {
        if (!Array.isArray(cue.words) || cue.words.length === 0) {
          problems.push(`moment ${index + 1} has a cue without words`);
        }
        if (!(Number(cue.end) > Number(cue.start))) {
          problems.push(`moment ${index + 1} has a bad cue time`);
        }
      }
    });
  }
  const summary = clipSummary(analysis);
  const line = `${label} clip "${clip.title}" (${Number(clip.duration).toFixed(1)}s): ${summary.moments} moment(s), ${summary.cues} cues, title "${summary.title}"`;
  if (problems.length === 0) {
    console.log(`PASS ${line}`);
    if (summary.sample) console.log(`     captions: ${summary.sample}`);
    return { state: 'pass' };
  }
  console.log(`FAIL ${line}`);
  for (const problem of problems) console.log(`     - ${problem}`);
  return { state: 'fail' };
}

async function analyzeClip(clip) {
  const response = await api(
    '/api/analyze',
    { method: 'POST', body: JSON.stringify({ uploadId: clip.uploadId }) },
    200_000,
  );
  if (!response.ok) {
    throw new Error(response.body?.error || response.text || `analysis failed with status ${response.status}`);
  }
  return response.body;
}

async function check() {
  let speechStream = null;
  let sessionId = null;
  const uploadIds = [];
  let exitCode = 1;
  let cleanupPromise = null;

  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        let failed = false;
        if (sessionId) {
          const stopSession = () =>
            api(
              '/api/live/stop',
              { method: 'POST', body: JSON.stringify({ id: sessionId }) },
              15_000,
            ).catch(() => null);
          let stopped = await stopSession();
          if (!stopped?.ok) stopped = await stopSession();
          if (stopped?.ok) {
            console.log('Live session stopped.');
          } else {
            failed = true;
            console.error(`FAIL: could not stop live session ${sessionId}.`);
          }
        }
        for (const uploadId of uploadIds) {
          await api(`/api/upload?id=${encodeURIComponent(uploadId)}`, { method: 'DELETE' }, 10_000).catch(() => {});
        }
        if (speechStream) await speechStream.stop();
        return failed;
      })();
    }
    return cleanupPromise;
  };

  const onSignal = (code) => {
    void cleanup().then((failed) => process.exit(failed ? 1 : code));
  };
  process.once('SIGINT', () => onSignal(130));
  process.once('SIGTERM', () => onSignal(143));

  try {
    const health = await api('/api/health', {}, 5000).catch(() => null);
    if (!health || !health.ok) {
      throw new Error(`Clutch is not reachable at ${baseUrl}. Start the local server first.`);
    }

    speechStream = await ensureSpeechStream();

    const started = await api(
      '/api/live/start',
      { method: 'POST', body: JSON.stringify({ url: streamUrl, autoClip: true, windowSeconds }) },
      60_000,
    );
    if (!started.ok) {
      const message = started.body?.error || started.text || `status ${started.status}`;
      if (started.status === 501) {
        throw new Error(`${message}\nRun this check against the local server, not the hosted preview.`);
      }
      throw new Error(`Could not start the live session: ${message}`);
    }
    sessionId = started.body.id;
    console.log(`Live session: ${sessionId}`);

    let info = null;
    const bufferDeadline = Date.now() + 60_000;
    while (Date.now() < bufferDeadline) {
      const status = await api(`/api/live/status?id=${sessionId}`, {}, 10_000);
      if (!status.ok) throw new Error(status.body?.error || 'Could not read the live session status.');
      info = status.body;
      if (info.status === 'error') throw new Error(info.error || 'The live stream failed.');
      if (info.status === 'live' && info.bufferedSeconds >= windowSeconds + 1) break;
      await sleep(1000);
    }
    if (!info || info.status !== 'live' || info.bufferedSeconds < windowSeconds + 1) {
      throw new Error(`Timed out waiting for the live buffer (got ${info?.bufferedSeconds ?? 0}s).`);
    }

    let liveClip = null;
    const captureDeadline = Date.now() + 30_000;
    while (Date.now() < captureDeadline) {
      const captured = await api(
        '/api/live/capture',
        { method: 'POST', body: JSON.stringify({ id: sessionId, seconds: windowSeconds }) },
        120_000,
      );
      if (captured.ok) {
        liveClip = captured.body;
        break;
      }
      const message = captured.body?.error || `status ${captured.status}`;
      if (captured.status === 409 && /already being cut|still buffering/i.test(message)) {
        await sleep(1000);
        continue;
      }
      throw new Error(`Could not cut a live clip: ${message}`);
    }
    if (!liveClip) throw new Error('Timed out waiting to cut a live clip.');
    uploadIds.push(liveClip.uploadId);
    console.log(`Live clip cut: "${liveClip.title}" (${Number(liveClip.duration).toFixed(1)}s)`);

    let autoClip = null;
    const autoDeadline = Date.now() + 45_000;
    while (Date.now() < autoDeadline) {
      const status = await api(`/api/live/status?id=${sessionId}`, {}, 10_000);
      if (status.ok && Array.isArray(status.body.autoClips) && status.body.autoClips.length > 0) {
        autoClip = status.body.autoClips[0];
        break;
      }
      await sleep(1000);
    }
    if (!autoClip) throw new Error('Timed out waiting for auto-clip to cut a clip.');
    uploadIds.push(autoClip.uploadId);
    console.log(`Auto clip cut: "${autoClip.title}" (${Number(autoClip.duration).toFixed(1)}s)`);

    const live = inspectClip('Live', liveClip, await analyzeClip(liveClip));
    const auto = inspectClip('Auto', autoClip, await analyzeClip(autoClip));

    if (live.state === 'no-key' || auto.state === 'no-key') {
      console.log('');
      console.log('WAITING FOR KEY: the server has no DEEPGRAM_API_KEY, so speech-to-text is off.');
      console.log('Set DEEPGRAM_API_KEY for the local server (for example in .env.local), restart Clutch, then run:');
      console.log('  node scripts/live-speech-test.mjs check');
      console.log(`Server notice: ${live.notice || auto.notice}`);
      exitCode = 2;
    } else if (live.state === 'pass' && auto.state === 'pass') {
      console.log('');
      console.log('PASS: live and auto clips both have transcripts and caption cues.');
      exitCode = 0;
    } else {
      console.log('');
      console.log('FAIL: caption check failed. See the lines above.');
      exitCode = 1;
    }
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    const cleanupFailed = await cleanup();
    process.exit(cleanupFailed ? 1 : exitCode);
  }
}

async function streamMode() {
  if (await playlistReady()) {
    console.log(`Speech stream is already running: ${streamUrl}`);
    return;
  }
  let stream;
  try {
    stream = await startSpeechStream();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  console.log(`Speech stream ready: ${streamUrl}`);
  console.log('Use this URL in Clutch live capture. Press Ctrl+C to stop.');

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await stream.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  stream.child.once('exit', (code, signal) => {
    if (stopping) return;
    console.error(`Speech stream stopped (${code ?? signal}).${stream.getLog() ? `\n${stream.getLog()}` : ''}`);
    process.exit(1);
  });
}

const mode = process.argv[2] || 'check';
if (mode === 'stream') {
  await streamMode();
} else if (mode === 'check') {
  await check();
} else {
  fail('Use "stream" or "check". Example: node scripts/live-speech-test.mjs check');
}
