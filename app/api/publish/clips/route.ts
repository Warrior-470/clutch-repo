import { NextRequest } from 'next/server';
import { PUBLISH_MAX_CLIP_BYTES } from '@/lib/publish';
import {
  PUBLISH_WORKSPACE_ID,
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
  publishWriteAllowed,
} from '@/lib/server/publish/config';
import { getPublishAccountForUpload, insertPublishClip } from '@/lib/server/publish/store';
import {
  cleanPublishClipFileName,
  cleanPublishClipTitle,
  isPublishRecordId,
  normalizePublishClipMime,
  parsePublishClipAspectRatio,
  parsePublishClipDuration,
} from '@/lib/server/publish/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TOO_LARGE_MESSAGE = 'That clip is larger than 95 MB. Export a shorter clip and try again.';

export async function POST(req: NextRequest) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db || !publishRuntime.files) {
    return publishUnavailableResponse(publishRuntime);
  }
  if (!publishWriteAllowed(req)) {
    return publishJsonError('This action is only available inside Clutch.', 403);
  }

  const db = publishRuntime.db;
  const files = publishRuntime.files;
  const params = req.nextUrl.searchParams;
  const accountId = params.get('accountId');
  if (!isPublishRecordId(accountId)) {
    return publishJsonError('Choose a connected account before uploading.', 400);
  }

  const mimeInfo = normalizePublishClipMime(req.headers.get('content-type'));
  if (!mimeInfo) {
    return publishJsonError('Upload an MP4 or WebM clip exported from Clutch.', 415);
  }
  if (!req.body) return publishJsonError('No clip was received.', 400);

  const declaredHeader = req.headers.get('content-length');
  let declaredBytes: number | null = null;
  if (declaredHeader !== null) {
    declaredBytes = Number(declaredHeader);
    if (!Number.isFinite(declaredBytes) || declaredBytes < 0) {
      return publishJsonError('Invalid clip upload.', 400);
    }
    if (declaredBytes > PUBLISH_MAX_CLIP_BYTES) {
      return publishJsonError(TOO_LARGE_MESSAGE, 413);
    }
    if (declaredBytes === 0) return publishJsonError('The clip file is empty.', 400);
  }

  let account;
  try {
    account = await getPublishAccountForUpload(db, PUBLISH_WORKSPACE_ID, accountId);
  } catch (error) {
    console.error(
      '[publish] could not read account before upload',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('Could not check that account. Try again.', 500);
  }
  if (!account) {
    return publishJsonError('Connect that account again before uploading.', 404);
  }
  if (account.provider !== 'youtube' && account.provider !== 'tiktok' && account.provider !== 'instagram' && account.provider !== 'x') {
    return publishJsonError('That connected account cannot receive clips.', 400);
  }

  const title = cleanPublishClipTitle(params.get('title'));
  const fileName = cleanPublishClipFileName(params.get('fileName'), mimeInfo.extension);
  const durationSeconds = parsePublishClipDuration(params.get('duration'));
  const aspectRatio = parsePublishClipAspectRatio(params.get('aspectRatio'));
  const clipId = crypto.randomUUID();
  const createdAt = Date.now();
  const r2Key = `publish/clips/${PUBLISH_WORKSPACE_ID}/${clipId}.${mimeInfo.extension}`;

  let bytes = 0;
  let tooLarge = false;
  const limiter = req.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > PUBLISH_MAX_CLIP_BYTES) {
          tooLarge = true;
          controller.error(new Error('TOO_LARGE'));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );

  try {
    await files.put(r2Key, limiter, {
      httpMetadata: { contentType: mimeInfo.mimeType },
    });
  } catch (error) {
    if (tooLarge) return publishJsonError(TOO_LARGE_MESSAGE, 413);
    if (bytes === 0) return publishJsonError('The clip file is empty.', 400);
    if (declaredBytes !== null && bytes !== declaredBytes) {
      return publishJsonError('The upload stopped before it finished. Try again.', 400);
    }
    console.error(
      '[publish] clip upload failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('The clip could not be uploaded. Try again.', 502);
  }

  if (bytes === 0) {
    await files.delete(r2Key).catch(() => {});
    return publishJsonError('The clip file is empty.', 400);
  }
  if (declaredBytes !== null && bytes !== declaredBytes) {
    await files.delete(r2Key).catch(() => {});
    return publishJsonError('The upload stopped before it finished. Try again.', 400);
  }

  try {
    const clip = await insertPublishClip(db, {
      id: clipId,
      workspaceId: PUBLISH_WORKSPACE_ID,
      accountId: account.id,
      provider: account.provider,
      providerAccountId: account.providerAccountId,
      title,
      fileName,
      mimeType: mimeInfo.mimeType,
      sizeBytes: bytes,
      durationSeconds,
      aspectRatio,
      r2Key,
      createdAt,
    });
    return Response.json(
      { clip },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    await files.delete(r2Key).catch(() => {});
    console.error(
      '[publish] could not save clip metadata',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('The clip could not be saved. Try again.', 500);
  }
}
