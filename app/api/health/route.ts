import { isWorkersRuntime } from '@/lib/server/runtime';
import { getTwitchLookupHealth } from '@/lib/server/twitch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export function GET() {
  return Response.json(
    {
      ok: true,
      runtime: isWorkersRuntime() ? 'workers' : 'node',
      twitchLookup: getTwitchLookupHealth(),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
