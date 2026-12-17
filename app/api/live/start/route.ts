import { NextRequest } from 'next/server';
import { LiveError, startLiveSession, stopLiveSession } from '@/lib/server/live';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid live stream request.', 400);
  }
  if (!body || typeof body !== 'object') return jsonError('Invalid live stream request.', 400);

  try {
    const info = await startLiveSession(
      body as {
        url?: unknown;
        twitch?: unknown;
        autoClip?: unknown;
        windowSeconds?: unknown;
      },
    );
    if (req.signal.aborted) {
      await stopLiveSession(info.id);
      return new Response(null, { status: 499 });
    }
    return Response.json(info);
  } catch (error) {
    if (error instanceof LiveError) return jsonError(error.message, error.status);
    console.error('[live] start failed');
    return jsonError('Could not start live capture. Try again.', 500);
  }
}
