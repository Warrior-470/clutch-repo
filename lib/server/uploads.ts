import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isUploadId, isUploadExtension, UPLOAD_EXTENSIONS } from '@/lib/upload';
import { UPLOADS_DIR } from './media';

interface StoredUpload {
  videoPath: string;
  ext: string;
}

/** Reads an upload's metadata and checks that its extension is still allowed. */
export async function readUpload(uploadId: unknown): Promise<StoredUpload | null> {
  if (!isUploadId(uploadId)) return null;
  try {
    const meta = JSON.parse(
      await readFile(path.join(UPLOADS_DIR, `${uploadId}.json`), 'utf8'),
    ) as { ext?: unknown };
    if (typeof meta.ext !== 'string' || !isUploadExtension(meta.ext)) return null;
    return {
      videoPath: path.join(UPLOADS_DIR, `${uploadId}.${meta.ext}`),
      ext: meta.ext,
    };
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

const MAX_UPLOAD_AGE_MS = 24 * 60 * 60 * 1000;

/** Removes upload files older than a day so abandoned imports do not fill the disk. */
export async function pruneUploads(maxAgeMs = MAX_UPLOAD_AGE_MS): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  const entries = await readdir(UPLOADS_DIR);
  await Promise.all(
    entries
      .filter((name) => name !== '.gitkeep')
      .map(async (name) => {
        const filePath = path.join(UPLOADS_DIR, name);
        try {
          const info = await stat(filePath);
          if (info.isFile() && info.mtimeMs < cutoff) await unlink(filePath);
        } catch {
          // The file may already be gone.
        }
      }),
  );
}
