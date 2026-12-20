import { NextRequest } from 'next/server';
import { isLiveSessionId } from '@/lib/live';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { captureLiveClip, LiveError } from '@/lib/server/live';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function POST(req: NextRequest) {
  if (isWorkersRuntime()) {
    return jsonError(
      'Live capture is unavailable in this hosted preview because it needs native FFmpeg. Run Clutch locally to clip a live stream.',
      501,
    );
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid live capture request.', 400);
  }
  if (!body || typeof body !== 'object') return jsonError('Invalid live capture request.', 400);
  const { id, seconds } = body as { id?: unknown; seconds?: unknown };
  if (!isLiveSessionId(id)) return jsonError('Invalid live session.', 400);

  try {
    const clip = await captureLiveClip(id, seconds);
    return Response.json(clip);
  } catch (error) {
    if (error instanceof LiveError) return jsonError(error.message, error.status);
    console.error('[live] capture route failed');
    return jsonError('Could not cut this live moment. Try again.', 500);
  }
}
