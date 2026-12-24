import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isUploadId, isUploadExtension, UPLOAD_EXTENSIONS } from '@/lib/upload';
import { UPLOADS_DIR } from './media';

/** Returns the stored video path for an upload, or null when it is missing or invalid. */
export async function readUpload(uploadId: unknown): Promise<string | null> {
  if (!isUploadId(uploadId)) return null;
  try {
    const meta = JSON.parse(
      await readFile(path.join(UPLOADS_DIR, `${uploadId}.json`), 'utf8'),
    ) as { ext?: unknown };
    if (typeof meta.ext !== 'string' || !isUploadExtension(meta.ext)) return null;
    return path.join(UPLOADS_DIR, `${uploadId}.${meta.ext}`);
  } catch {
    return null;
  }
}

/** Deletes one upload's video and metadata. Missing files are ignored. */
export async function deleteUpload(uploadId: unknown): Promise<void> {
  if (!isUploadId(uploadId)) return;
  const suffixes = ['.json', ...UPLOAD_EXTENSIONS.map((ext) => `.${ext}`)];
  await Promise.all(
    suffixes.map((suffix) => unlink(path.join(UPLOADS_DIR, `${uploadId}${suffix}`)).catch(() => {})),
  );
}

const CANCEL_MARKER_SUFFIX = '.cancel';
const CANCEL_MARKER_MAX_AGE_MS = 10 * 60 * 1000;

/** Leaves a short-lived marker so an in-flight upload knows it was cancelled. */
export async function markUploadCancelled(uploadId: unknown): Promise<void> {
  if (!isUploadId(uploadId)) return;
  await mkdir(UPLOADS_DIR, { recursive: true });
  await writeFile(path.join(UPLOADS_DIR, `${uploadId}${CANCEL_MARKER_SUFFIX}`), '', 'utf8').catch(
    () => {},
  );
}

export async function isUploadCancelled(uploadId: string): Promise<boolean> {
  try {
    await stat(path.join(UPLOADS_DIR, `${uploadId}${CANCEL_MARKER_SUFFIX}`));
    return true;
  } catch {
    return false;
  }
}

export async function clearUploadCancelled(uploadId: string): Promise<void> {
  await unlink(path.join(UPLOADS_DIR, `${uploadId}${CANCEL_MARKER_SUFFIX}`)).catch(() => {});
}

const MAX_UPLOAD_AGE_MS = 24 * 60 * 60 * 1000;

/** Removes upload files older than a day (and cancel markers older than 10 minutes). */
export async function pruneUploads(maxAgeMs = MAX_UPLOAD_AGE_MS): Promise<void> {
  const now = Date.now();
  const entries = await readdir(UPLOADS_DIR);
  await Promise.all(
    entries
      .filter((name) => name !== '.gitkeep')
      .map(async (name) => {
        const filePath = path.join(UPLOADS_DIR, name);
        const limit = name.endsWith(CANCEL_MARKER_SUFFIX)
          ? Math.min(maxAgeMs, CANCEL_MARKER_MAX_AGE_MS)
          : maxAgeMs;
        try {
          const info = await stat(filePath);
          if (info.isFile() && info.mtimeMs < now - limit) await unlink(filePath);
        } catch {
          // The file may already be gone.
        }
      }),
  );
}
