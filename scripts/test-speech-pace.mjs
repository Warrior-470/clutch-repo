/**
 * Regression tests for paced speech-to-text requests on long VODs.
 *
 * Run: npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveSource(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = null;
    if (specifier.startsWith('@/')) target = resolveSource(path.join(root, specifier.slice(2)));
    else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      target = resolveSource(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    }
    if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { createSpeechClient, retryAfterMs, SPEECH_MAX_ATTEMPTS } = await import(
  '../lib/client/speech-pace.ts'
);

function fakeClock() {
  let now = 0;
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
    now += ms;
  };
  return {
    now: () => now,
    sleep,
    waits,
    advance: (ms) => {
      now += ms;
    },
  };
}

const oneWord = (text) => ({ word: text, start: 0, end: 0.5, confidence: 0.9 });

test('a 4-hour VOD (24 chunks) stays under the 10-per-minute caller limit', async () => {
  const clock = fakeClock();
  const starts = [];
  const fetchImpl = async () => {
    // Same fixed 60-second window and 10-request caller limit as the preview guard.
    starts.push(clock.now());
    const windowStart = Math.floor(clock.now() / 60_000) * 60_000;
    const count = starts.filter((at) => Math.floor(at / 60_000) * 60_000 === windowStart).length;
    if (count > 10) {
      return new Response(JSON.stringify({ error: 'Too many transcription requests. Wait a minute and try again.' }), {
        status: 429,
        headers: { 'Retry-After': '60' },
      });
    }
    clock.advance(2000);
    return Response.json({ configured: true, words: [oneWord('chunk')] });
  };
  const client = createSpeechClient({ fetchImpl, now: clock.now, sleep: clock.sleep });
  const words = [];
  for (let index = 0; index < 24; index += 1) {
    const result = await client.transcribe(new Uint8Array([1, 2, 3]));
    words.push(...(result.words ?? []));
  }
  assert.equal(words.length, 24, 'every chunk must keep its captions');
  assert.equal(starts.length, 24, 'no chunk should need a retry');
  for (let i = 0; i < starts.length; i += 1) {
    const inWindow = starts.filter(
      (at) => at >= starts[i] && at < starts[i] + 60_000,
    ).length;
    assert.ok(inWindow <= 10, `at most 10 calls in any minute, saw ${inWindow}`);
  }
});

test('a 429 waits for Retry-After, retries, and keeps the captions', async () => {
  const clock = fakeClock();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: 'Too many transcription requests. Wait a minute and try again.' }), {
        status: 429,
        headers: { 'Retry-After': '60' },
      });
    }
    return Response.json({ configured: true, words: [oneWord('kept')] });
  };
  const client = createSpeechClient({ fetchImpl, now: clock.now, sleep: clock.sleep });
  const result = await client.transcribe(new Uint8Array([1, 2, 3]));
  assert.equal(calls, 2);
  assert.deepEqual(clock.waits, [60_000]);
  assert.equal(result.words?.length, 1);
});

test('a temporary 502 is retried and a 4-hour VOD keeps all captions', async () => {
  const clock = fakeClock();
  const starts = [];
  let failedOnce = false;
  const fetchImpl = async () => {
    starts.push(clock.now());
    const windowStart = Math.floor(clock.now() / 60_000) * 60_000;
    const count = starts.filter((at) => Math.floor(at / 60_000) * 60_000 === windowStart).length;
    if (count > 10) {
      return new Response(JSON.stringify({ error: 'Too many transcription requests. Wait a minute and try again.' }), {
        status: 429,
        headers: { 'Retry-After': '60' },
      });
    }
    if (!failedOnce && starts.length === 8) {
      failedOnce = true;
      return new Response(
        JSON.stringify({ error: 'Deepgram could not transcribe this audio (status 520).' }),
        { status: 502 },
      );
    }
    clock.advance(2000);
    return Response.json({ configured: true, words: [oneWord('chunk')] });
  };
  const client = createSpeechClient({ fetchImpl, now: clock.now, sleep: clock.sleep });
  const words = [];
  for (let index = 0; index < 24; index += 1) {
    const result = await client.transcribe(new Uint8Array([1, 2, 3]));
    words.push(...(result.words ?? []));
  }
  assert.equal(words.length, 24, 'every chunk must keep its captions after one 502');
  assert.equal(starts.length, 25, 'the failed chunk should retry once');
});

test('a temporary 502 retries with backoff and returns the captions', async () => {
  const clock = fakeClock();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        JSON.stringify({ error: 'Deepgram could not transcribe this audio (status 520).' }),
        { status: 502 },
      );
    }
    return Response.json({ configured: true, words: [oneWord('kept')] });
  };
  const client = createSpeechClient({
    fetchImpl,
    now: clock.now,
    sleep: clock.sleep,
    minIntervalMs: 0,
  });
  const result = await client.transcribe(new Uint8Array([1, 2, 3]));
  assert.equal(calls, 2);
  assert.deepEqual(clock.waits, [2_000]);
  assert.equal(result.words?.length, 1);
});

test('a caller gets a clear error after repeated 502 responses', async () => {
  const clock = fakeClock();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ error: 'Deepgram could not transcribe this audio (status 520).' }),
      { status: 502 },
    );
  };
  const client = createSpeechClient({
    fetchImpl,
    now: clock.now,
    sleep: clock.sleep,
    minIntervalMs: 0,
  });
  await assert.rejects(client.transcribe(new Uint8Array([1, 2, 3])), /status 520/);
  assert.equal(calls, SPEECH_MAX_ATTEMPTS);
});

test('a caller gets a clear error after repeated 429 responses', async () => {
  const clock = fakeClock();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: 'Too many transcription requests. Wait a minute and try again.' }), {
      status: 429,
      headers: { 'Retry-After': '60' },
    });
  };
  const client = createSpeechClient({ fetchImpl, now: clock.now, sleep: clock.sleep });
  await assert.rejects(
    client.transcribe(new Uint8Array([1, 2, 3])),
    /Too many transcription requests/,
  );
  assert.equal(calls, SPEECH_MAX_ATTEMPTS);
});

test('Retry-After accepts seconds and HTTP dates, and caps the wait', () => {
  assert.equal(retryAfterMs('60', 0), 60_000);
  assert.equal(retryAfterMs('0', 0), 0);
  assert.equal(retryAfterMs('9999', 0), 120_000);
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:01:00 GMT', 0), 60_000);
  assert.equal(retryAfterMs(null, 0), null);
});
