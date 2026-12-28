import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { probeMedia, UPLOADS_DIR } from '@/lib/server/media';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { isSameOriginRequest } from '@/lib/server/request';
import {
  clearUploadCancelled,
  deleteUpload,
  isUploadCancelled,
  markUploadCancelled,
  pruneUploads,
  readUpload,
} from '@/lib/server/uploads';
import {
  MAX_STREAM_LIMIT_LABEL,
  MAX_STREAM_SECONDS,
  type UploadResponse,
} from '@/lib/types';
import {
  getUploadExtension,
  isUploadId,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_MB,
  mimeForExtension,
  titleFromFileName,
  UPLOAD_FORMAT_ERROR,
} from '@/lib/upload';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

const TOO_LARGE_MESSAGE = `That file is larger than ${MAX_UPLOAD_MB} MB. Trim it or export a smaller VOD first.`;

async function discardUploadFiles(id: string): Promise<void> {
  await deleteUpload(id);
  await clearUploadCancelled(id);
}

export async function POST(req: NextRequest) {
  if (isWorkersRuntime()) {
    return jsonError(
      'Stream import is unavailable in this hosted preview because it needs native FFmpeg. Run Clutch locally to import streams.',
      501,
    );
  }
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
  const requestedId = req.headers.get('x-upload-id');
  const id = isUploadId(requestedId) ? requestedId : randomUUID();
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

  // A cancelled upload can close the body early without raising an error.
  // Drop the partial file instead of probing or storing it.
  const cancelled = async () => req.signal.aborted || (await isUploadCancelled(id));
  if ((await cancelled()) || (declared > 0 && bytes !== declared)) {
    await discardUploadFiles(id);
    if (declared > 0 && bytes !== declared) {
      return jsonError('The upload stopped before it finished. Check your connection and try again.', 400);
    }
    return new Response(null, { status: 400 });
  }

  try {
    const info = await probeMedia(filePath);
    if (await cancelled()) {
      await discardUploadFiles(id);
      return new Response(null, { status: 400 });
    }
    if (info.duration < 8) {
      await discardUploadFiles(id);
      return jsonError('That stream is too short. Use a clip of at least 8 seconds.', 422);
    }
    if (info.duration > MAX_STREAM_SECONDS) {
      await discardUploadFiles(id);
      return jsonError(
        `That stream is longer than ${MAX_STREAM_LIMIT_LABEL}. Split it and import each part.`,
        422,
      );
    }

    const title = titleFromFileName(base);

    if (await cancelled()) {
      await discardUploadFiles(id);
      return new Response(null, { status: 400 });
    }

    await writeFile(path.join(UPLOADS_DIR, `${id}.json`), JSON.stringify({ ext }), 'utf8');
    // A cancel request can arrive while the metadata is being written.
    if (await cancelled()) {
      await discardUploadFiles(id);
      return new Response(null, { status: 400 });
    }
    await clearUploadCancelled(id);
    await pruneUploads().catch(() => {});
    const result: UploadResponse = { uploadId: id, title };
    return Response.json(result);
  } catch (error) {
    await discardUploadFiles(id);
    console.error('[upload] probe failed', error);
    return jsonError('Could not read that video. Try an MP4 (H.264) file.', 422);
  }
}

export async function GET(req: NextRequest) {
  if (isWorkersRuntime()) {
    return jsonError(
      'Stored video playback is unavailable in this hosted preview because it needs local files. Run Clutch locally to preview captured clips.',
      501,
    );
  }
  const id = req.nextUrl.searchParams.get('id');
  if (!isUploadId(id)) return jsonError('Invalid upload id.', 400);
  const videoPath = await readUpload(id);
  if (!videoPath) return jsonError('This upload has expired. Import the stream again.', 404);

  let data: Buffer;
  try {
    data = await readFile(videoPath);
  } catch {
    return jsonError('This upload has expired. Import the stream again.', 404);
  }
  if (data.length === 0) return jsonError('This upload is empty.', 404);

  const type = mimeForExtension(path.extname(videoPath).slice(1));
  const baseHeaders: Record<string, string> = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Disposition': 'inline',
  };

  const rangeHeader = req.headers.get('range');
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (match[1] === '' && match[2] === '')) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${data.length}` },
      });
    }
    let start: number;
    let end: number;
    if (match[1] === '') {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${data.length}` },
        });
      }
      start = Math.max(0, data.length - suffix);
      end = data.length - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? data.length - 1 : Math.min(data.length - 1, Number(match[2]));
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= data.length || end < start) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${data.length}` },
        });
      }
    }
    const chunk = data.subarray(start, end + 1);
    return new Response(new Uint8Array(chunk), {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(chunk.length),
      },
    });
  }

  return new Response(new Uint8Array(data), {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(data.length) },
  });
}

export async function DELETE(req: NextRequest) {
  if (isWorkersRuntime()) {
    return jsonError('Stored uploads are unavailable in this hosted preview.', 501);
  }
  if (!isSameOriginRequest(req)) {
    return jsonError('This action is only available inside Clutch.', 403);
  }
  const id = req.nextUrl.searchParams.get('id');
  if (!isUploadId(id)) return jsonError('Invalid upload id.', 400);
  // If the upload is still in flight, leave a marker so it cleans up after itself.
  if (!(await readUpload(id))) await markUploadCancelled(id);
  await deleteUpload(id);
  return new Response(null, { status: 204 });
}
