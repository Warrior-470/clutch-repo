import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'node_modules/next/dist/server/next-server.js');

const source = await readFile(target, 'utf8');
const marker = 'getMiddlewareConfig() {\n        if (process.env.NEXT_MINIMAL) return;';
const patched = 'getMiddlewareConfig() {\n        return; // Cloudflare Workers cannot dynamically require the functions manifest; this app has no Node middleware.';

if (source.includes(patched)) {
  process.exit(0);
}

if (!source.includes(marker)) {
  throw new Error('Next.js next-server.js changed; update scripts/patch-workers-next.mjs');
}

await writeFile(target, source.replace(marker, patched));
