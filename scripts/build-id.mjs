/**
 * Build id for the app bundle. It hashes the files that make up the deployed
 * app, so the smoke check can compare the preview with the local source.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const INPUTS = [
  'app',
  'components',
  'lib',
  'public',
  'middleware.ts',
  'next.config.ts',
  'package.json',
  'package-lock.json',
];

function listFiles(root, relative, files) {
  const entries = readdirSync(path.join(root, relative), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) listFiles(root, child, files);
    else if (entry.isFile()) files.push(child);
  }
}

export function computeBuildId(root) {
  const hash = createHash('sha256');
  const files = [];
  for (const input of INPUTS) {
    const full = path.join(root, input);
    const stat = statSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) listFiles(root, input, files);
    else if (stat.isFile()) files.push(input);
  }
  for (const relative of files) {
    hash.update(relative.split(path.sep).join('/'));
    hash.update('\0');
    hash.update(readFileSync(path.join(root, relative)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}
