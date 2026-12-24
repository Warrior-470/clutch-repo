import { isWorkersRuntime } from '@/lib/server/runtime';
import { getActiveLiveSessionsInfo } from '@/lib/server/live';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function GET() {
  if (isWorkersRuntime()) {
    return jsonError(
      'Live capture is unavailable in this hosted preview because it needs native FFmpeg. Run Clutch locally to clip a live stream.',
      501,
    );
  }
  try {
    const sessions = await getActiveLiveSessionsInfo();
    return Response.json({ sessions });
  } catch {
    console.error('[live] sessions failed');
    return jsonError('Could not read the live streams. Try again.', 500);
  }
}
