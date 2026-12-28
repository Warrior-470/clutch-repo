import { NextRequest } from 'next/server';
import { isLiveSessionId } from '@/lib/live';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { stopLiveSession } from '@/lib/server/live';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
    return jsonError('Invalid live session request.', 400);
  }
  const id = body && typeof body === 'object' ? (body as { id?: unknown }).id : undefined;
  if (!isLiveSessionId(id)) return jsonError('Invalid live session.', 400);
  try {
    await stopLiveSession(id);
    return new Response(null, { status: 204 });
  } catch {
    console.error('[live] stop failed');
    return jsonError('Could not stop the live stream. Try again.', 500);
  }
}
