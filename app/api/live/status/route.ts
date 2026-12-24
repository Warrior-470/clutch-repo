import { NextRequest } from 'next/server';
import { isLiveSessionId } from '@/lib/live';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { getActiveTwitchSessionInfo, getLiveSessionInfo } from '@/lib/server/live';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function GET(req: NextRequest) {
  if (isWorkersRuntime()) {
    return jsonError(
      'Live capture is unavailable in this hosted preview because it needs native FFmpeg. Run Clutch locally to clip a live stream.',
      501,
    );
  }
  const id = req.nextUrl.searchParams.get('id');
  if (id !== null && !isLiveSessionId(id)) return jsonError('Invalid live session.', 400);
  try {
    if (id === null) {
      const active = await getActiveTwitchSessionInfo();
      if (!active) return jsonError('No active live session.', 404);
      return Response.json(active);
    }
    const info = await getLiveSessionInfo(id);
    if (!info) return jsonError('This live session has ended. Start the live stream again.', 404);
    return Response.json(info);
  } catch {
    console.error('[live] status failed');
    return jsonError('Could not read the live stream status. Try again.', 500);
  }
}
