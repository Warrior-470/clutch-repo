/**
 * Regression tests for automatic clip length selection.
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

const { findMoments } = await import('../lib/highlights.ts');
const { MAX_CLIP_SECONDS } = await import('../lib/types.ts');

function makeWords(duration, strongFrom, strongTo) {
  const words = [];
  let t = 0.2;
  let i = 0;
  while (t < duration - 0.4) {
    const strong = t >= strongFrom && t < strongTo;
    const text = strong ? (i % 2 ? 'what is happening!' : 'no way!') : (i % 2 ? 'and then' : 'we looked');
    words.push({ word: text.replace('!', ''), punctuated_word: text, start: t, end: t + 0.32 });
    t += 0.55;
    i++;
  }
  return words;
}

function makeEnergy(duration, strongFrom, strongTo) {
  const energy = [];
  for (let t = 0; t < duration; t += 0.5) {
    energy.push(t >= strongFrom && t < strongTo ? 0.95 : 0.18);
  }
  return { energy, energyStep: 0.5 };
}

test('automatic selection keeps clips from 30 to 120 seconds', () => {
  assert.equal(MAX_CLIP_SECONDS, 120);
  const duration = 300;
  const moments = findMoments({
    duration,
    ...makeEnergy(duration, 120, 240),
    words: makeWords(duration, 120, 240),
  });
  assert.ok(moments.length > 0, 'expected at least one moment');
  for (const moment of moments) {
    const seconds = Number((moment.end - moment.start).toFixed(1));
    assert.ok(seconds >= 30, `clip is shorter than 30s: ${seconds}s`);
    assert.ok(seconds <= 120, `clip is longer than 120s: ${seconds}s`);
  }
  const longest = Math.max(...moments.map((moment) => moment.end - moment.start));
  assert.ok(longest >= 90, `expected a long window, got ${longest}s`);
  assert.ok(
    moments.some((moment) => moment.start <= 160 && moment.end >= 180),
    'expected a selected window in the high-rated region',
  );
});

test('short sources keep the scaled clip length', () => {
  const duration = 20;
  const moments = findMoments({
    duration,
    ...makeEnergy(duration, 4, 12),
    words: makeWords(duration, 4, 12),
  });
  assert.equal(moments.length, 1);
  assert.equal(Number((moments[0].end - moments[0].start).toFixed(1)), 14.4);
});
