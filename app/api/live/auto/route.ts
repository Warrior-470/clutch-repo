import { NextRequest } from 'next/server';
import { isLiveSessionId } from '@/lib/live';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { LiveError, setLiveAuto } from '@/lib/server/live';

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
    return jsonError('Invalid auto-clip request.', 400);
  }
  if (!body || typeof body !== 'object') return jsonError('Invalid auto-clip request.', 400);
  const { id, enabled, windowSeconds } = body as {
    id?: unknown;
    enabled?: unknown;
    windowSeconds?: unknown;
  };
  if (!isLiveSessionId(id)) return jsonError('Invalid live session.', 400);

  try {
    const info = await setLiveAuto(id, { enabled, windowSeconds });
    return Response.json(info);
  } catch (error) {
    if (error instanceof LiveError) return jsonError(error.message, error.status);
    console.error('[live] auto route failed');
    return jsonError('Could not change auto-clip. Try again.', 500);
  }
}
