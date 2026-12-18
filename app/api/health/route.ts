import { isWorkersRuntime } from '@/lib/server/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export function GET() {
  return Response.json(
    { ok: true, runtime: isWorkersRuntime() ? 'workers' : 'node' },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
