import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { probeMedia, UPLOADS_DIR } from '@/lib/server/media';
import { deleteUpload, pruneUploads } from '@/lib/server/uploads';
import { MAX_STREAM_SECONDS, type UploadResponse } from '@/lib/types';
import {
  getUploadExtension,
  isUploadId,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_MB,
  UPLOAD_FORMAT_ERROR,
} from '@/lib/upload';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

const TOO_LARGE_MESSAGE = `That file is larger than ${MAX_UPLOAD_MB} MB. Trim it or export a smaller VOD first.`;

export async function POST(req: NextRequest) {
  let rawName = 'stream.mp4';
  try {
    rawName = decodeURIComponent(req.headers.get('x-filename') || 'stream.mp4');
  } catch {
    rawName = req.headers.get('x-filename') || 'stream.mp4';
  }
  const base = path.basename(rawName).replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'stream.mp4';
  const mime = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const ext = getUploadExtension(base, mime);
  if (!ext) return jsonError(UPLOAD_FORMAT_ERROR, 415);
  if (!req.body) return jsonError('No video was received.', 400);

  const declared = Number(req.headers.get('content-length') || 0);
  if (declared > MAX_UPLOAD_BYTES) return jsonError(TOO_LARGE_MESSAGE, 413);

  await mkdir(UPLOADS_DIR, { recursive: true });
  const id = randomUUID();
  const filePath = path.join(UPLOADS_DIR, `${id}.${ext}`);
  let bytes = 0;
  let tooLarge = false;

  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > MAX_UPLOAD_BYTES) {
        tooLarge = true;
        callback(new Error('TOO_LARGE'));
      } else {
        callback(null, chunk);
      }
    },
  });

  try {
    const nodeStream = Readable.fromWeb(req.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(nodeStream, limiter, createWriteStream(filePath));
  } catch {
    await unlink(filePath).catch(() => {});
    if (tooLarge) return jsonError(TOO_LARGE_MESSAGE, 413);
    return jsonError('The upload stopped before it finished. Check your connection and try again.', 400);
  }

  if (bytes === 0) {
    await unlink(filePath).catch(() => {});
    return jsonError('No video was received.', 400);
  }

  try {
    const info = await probeMedia(filePath);
    if (info.duration < 8) {
      await deleteUpload(id);
      return jsonError('That stream is too short. Use a clip of at least 8 seconds.', 422);
    }
    if (info.duration > MAX_STREAM_SECONDS) {
      await deleteUpload(id);
      return jsonError('That stream is longer than 60 minutes. Split it and import each part.', 422);
    }

    const title =
      base
        .replace(/\.[^.]+$/, '')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 64) || 'Untitled stream';

    await writeFile(path.join(UPLOADS_DIR, `${id}.json`), JSON.stringify({ ext }), 'utf8');
    await pruneUploads().catch(() => {});
    const result: UploadResponse = { uploadId: id, title };
    return Response.json(result);
  } catch (error) {
    await deleteUpload(id);
    console.error('[upload] probe failed', error);
    return jsonError('Could not read that video. Try an MP4 (H.264) file.', 422);
  }
}

export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id');
  if (!isUploadId(id)) return jsonError('Invalid upload id.', 400);
  await deleteUpload(id);
  return new Response(null, { status: 204 });
}
