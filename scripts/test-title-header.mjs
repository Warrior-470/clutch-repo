/** Regression tests for clip title headers and the Node ASS export. */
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
    if (specifier.startsWith('@/')) {
      target = resolveSource(path.join(root, specifier.slice(2)));
    } else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      target = resolveSource(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    }
    if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { HEADER_MAX_CHARS, fitHeaderFontSize, headerLines, normalizeHeader } = await import(
  '../lib/header.ts'
);
const { buildAss } = await import('../lib/server/ass.ts');

test('header text is trimmed, collapsed, and capped', () => {
  assert.equal(normalizeHeader('  Kai   calls speed  '), 'Kai calls speed');
  assert.equal(normalizeHeader(''), '');
  assert.equal(normalizeHeader(null), '');
  assert.equal(normalizeHeader('x'.repeat(80)).length, HEADER_MAX_CHARS);
  assert.equal(HEADER_MAX_CHARS, 48);
});

test('header wraps to short lines and cuts long text with an ellipsis', () => {
  assert.deepEqual(headerLines('Kai calls speed'), ['Kai calls speed']);
  assert.deepEqual(headerLines('Kai calls speed on the phone'), [
    'Kai calls speed on',
    'the phone',
  ]);
  assert.deepEqual(headerLines('CLUTCH / LOUD REACTION'), ['CLUTCH / LOUD', 'REACTION']);
  assert.ok(fitHeaderFontSize(['CLUTCH / LOUD REACTION'], 0.87, 0.064, 0.02) < 0.064);
  assert.equal(fitHeaderFontSize(['Kai'], 0.87, 0.064, 0.02), 0.064);
  assert.deepEqual(headerLines(''), []);
  const long = headerLines('One two three four five six seven eight nine ten eleven twelve');
  assert.equal(long.length, 2);
  assert.ok(long[long.length - 1].endsWith('…'));
  assert.ok(long.every((line) => line.length <= 23));
});

test('ASS export adds a top title header for the whole clip', () => {
  const ass = buildAss({
    clipStart: 10,
    clipEnd: 20,
    cues: [],
    styleId: 'punch',
    header: 'Kai calls speed',
  });
  assert.match(ass, /Style: Header,Archivo Black,/);
  assert.match(ass, /Dialogue: 0,0:00:00\.00,0:00:10\.00,Header,,0,0,0,,.*Kai calls speed/);

  const spaces = buildAss({
    clipStart: 0,
    clipEnd: 5,
    cues: [],
    styleId: 'punch',
    header: '   ',
  });
  assert.doesNotMatch(spaces, /Dialogue: .*Header/);
});
