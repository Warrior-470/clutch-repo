import { NextRequest } from 'next/server';
import { normalizeVodRange } from '@/lib/vod';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { isSameOriginRequest } from '@/lib/server/request';
import { importVodToUpload, VodError } from '@/lib/server/vod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** Downloads a VOD link on the local Node server and returns a normal upload id. */
export async function POST(req: NextRequest) {
  if (isWorkersRuntime()) {
    return jsonError(
      'VOD link downloads are unavailable in this hosted preview because they need native FFmpeg. Use the VOD link button to check short links in your browser.',
      501,
    );
  }
  if (!isSameOriginRequest(req)) {
    return jsonError('This route is only available inside Clutch.', 403);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid VOD link request.', 400);
  }
  if (!body || typeof body !== 'object') {
    return jsonError('Invalid VOD link request.', 400);
  }
  const payload = body as { url?: unknown; startSeconds?: unknown; lengthSeconds?: unknown };
  const rangeCheck = normalizeVodRange(payload.startSeconds, payload.lengthSeconds);
  if (!rangeCheck.ok) return jsonError(rangeCheck.error, 422);
  try {
    const result = await importVodToUpload(payload.url, {
      range: rangeCheck.range,
      signal: req.signal,
    });
    return Response.json(result);
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    if (error instanceof VodError) return jsonError(error.message, error.status);
    console.error('[vod] import failed', error instanceof Error ? error.message : 'unknown error');
    return jsonError('Could not check that VOD link. Try again.', 500);
  }
}
