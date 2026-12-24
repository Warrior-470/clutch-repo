import { NextRequest } from 'next/server';
import { PUBLISH_INSTAGRAM_MP4_MESSAGE, PUBLISH_MAX_CLIP_BYTES } from '@/lib/publish';
import {
  getPublishRuntime,
  publishJsonError,
  publishUnavailableResponse,
  publishWriteAllowed,
} from '@/lib/server/publish/config';
import {
  PUBLISH_CLIP_DURATION_MATCH_TOLERANCE_SECONDS,
  readPublishClipMediaInfo,
} from '@/lib/server/publish/media';
import { getPublishAccountForUpload, insertPublishClip } from '@/lib/server/publish/store';
import {
  PUBLISH_CLIP_SIGNATURE_BYTES,
  cleanPublishClipFileName,
  cleanPublishClipTitle,
  isPublishRecordId,
  matchesPublishClipSignature,
  normalizePublishClipMime,
  parsePublishClipAspectRatio,
  parsePublishClipDuration,
} from '@/lib/server/publish/validation';
import { resolvePublishWorkspace } from '@/lib/server/publish/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TOO_LARGE_MESSAGE = 'That clip is larger than 95 MB. Export a shorter clip and try again.';

export async function POST(req: NextRequest) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.db || !publishRuntime.files) {
    return publishUnavailableResponse(publishRuntime);
  }
  const workspace = await resolvePublishWorkspace(req);
  if (!workspace.ok) return workspace.response;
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
    account = await getPublishAccountForUpload(db, workspace.workspaceId, accountId);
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
  if (account.provider === 'instagram' && mimeInfo.mimeType !== 'video/mp4') {
    return publishJsonError(PUBLISH_INSTAGRAM_MP4_MESSAGE, 415);
  }

  const title = cleanPublishClipTitle(params.get('title'));
  const fileName = cleanPublishClipFileName(params.get('fileName'), mimeInfo.extension);
  const durationSeconds = parsePublishClipDuration(params.get('duration'));
  if (durationSeconds === null) {
    return publishJsonError(
      'The clip duration is missing or out of range. Export a clip between 5 and 120 seconds and try again.',
      400,
    );
  }
  const aspectRatio = parsePublishClipAspectRatio(params.get('aspectRatio'));
  if (!aspectRatio) {
    return publishJsonError(
      'The clip shape is missing or not supported. Export the clip again and try again.',
      400,
    );
  }
  const clipId = crypto.randomUUID();
  const createdAt = Date.now();
  const r2Key = `publish/clips/${workspace.workspaceId}/${clipId}.${mimeInfo.extension}`;

  let bytes = 0;
  let tooLarge = false;
  let invalidType = false;
  let signatureChecked = false;
  let prefix = new Uint8Array(0);
  const limiter = req.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > PUBLISH_MAX_CLIP_BYTES) {
          tooLarge = true;
          controller.error(new Error('TOO_LARGE'));
          return;
        }
        if (signatureChecked) {
          controller.enqueue(chunk);
          return;
        }
        const next = new Uint8Array(prefix.byteLength + chunk.byteLength);
        next.set(prefix);
        next.set(chunk, prefix.byteLength);
        prefix = next;
        if (prefix.byteLength < PUBLISH_CLIP_SIGNATURE_BYTES) return;
        signatureChecked = true;
        if (!matchesPublishClipSignature(prefix, mimeInfo.mimeType)) {
          invalidType = true;
          controller.error(new Error('INVALID_TYPE'));
          return;
        }
        controller.enqueue(prefix);
        prefix = new Uint8Array(0);
      },
      flush(controller) {
        if (tooLarge || invalidType || signatureChecked) return;
        signatureChecked = true;
        if (!matchesPublishClipSignature(prefix, mimeInfo.mimeType)) {
          invalidType = true;
          controller.error(new Error('INVALID_TYPE'));
          return;
        }
        if (prefix.byteLength > 0) controller.enqueue(prefix);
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
    if (invalidType) {
      await files.delete(r2Key).catch(() => {});
      return publishJsonError('Upload an MP4 or WebM clip exported from Clutch.', 415);
    }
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

  let stored;
  try {
    stored = await files.get(r2Key);
  } catch (error) {
    await files.delete(r2Key).catch(() => {});
    console.error(
      '[publish] could not read uploaded clip',
      error instanceof Error ? error.name : 'unknown',
    );
    return publishJsonError('The clip could not be checked. Try again.', 502);
  }
  if (!stored?.body) {
    await files.delete(r2Key).catch(() => {});
    return publishJsonError('The clip could not be checked. Try again.', 502);
  }

  const mediaInfo = await readPublishClipMediaInfo(stored.body, mimeInfo.mimeType);
  if (!mediaInfo) {
    await files.delete(r2Key).catch(() => {});
    return publishJsonError(
      'Clutch could not read the clip duration and shape. Export the clip again and try again.',
      400,
    );
  }
  const measuredDurationSeconds = parsePublishClipDuration(
    String(Number(mediaInfo.durationSeconds.toFixed(3))),
  );
  if (measuredDurationSeconds === null) {
    await files.delete(r2Key).catch(() => {});
    return publishJsonError(
      'The clip duration is missing or out of range. Export a clip between 5 and 120 seconds and try again.',
      400,
    );
  }
  const measuredAspectRatio = mediaInfo.aspectRatio;
  if (measuredAspectRatio === null || measuredAspectRatio !== aspectRatio) {
    await files.delete(r2Key).catch(() => {});
    return publishJsonError(
      'The clip shape does not match the video file. Export the clip again and try again.',
      400,
    );
  }
  if (
    Math.abs(measuredDurationSeconds - durationSeconds) >
    PUBLISH_CLIP_DURATION_MATCH_TOLERANCE_SECONDS
  ) {
    await files.delete(r2Key).catch(() => {});
    return publishJsonError(
      'The clip duration does not match the video file. Export the clip again and try again.',
      400,
    );
  }

  try {
    const clip = await insertPublishClip(db, {
      id: clipId,
      workspaceId: workspace.workspaceId,
      accountId: account.id,
      provider: account.provider,
      providerAccountId: account.providerAccountId,
      title,
      fileName,
      mimeType: mimeInfo.mimeType,
      sizeBytes: bytes,
      durationSeconds: measuredDurationSeconds,
      aspectRatio: measuredAspectRatio,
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
