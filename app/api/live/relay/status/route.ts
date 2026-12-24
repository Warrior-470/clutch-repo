import { NextRequest } from 'next/server';
import { LOCAL_RELAY_PROBE_MESSAGE, LOCAL_RELAY_PROBE_PARAM } from '@/lib/live';
import { isWorkersRuntime } from '@/lib/server/runtime';
import { relayOptionsResponse, withRelayCors } from '@/lib/server/request';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Lets a page on this computer find the local Node live relay. */
export function GET(req: NextRequest) {
  if (isWorkersRuntime()) {
    return Response.json({ ok: false }, { status: 404 });
  }
  // The iframe probe needs no fetch, so an absent local relay stays silent in the console.
  if (req.nextUrl.searchParams.get(LOCAL_RELAY_PROBE_PARAM) === '1') {
    return new Response(
      `<!doctype html><script>window.parent.postMessage(${JSON.stringify(LOCAL_RELAY_PROBE_MESSAGE)}, "*");</script>`,
      {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    );
  }
  return withRelayCors(
    req,
    Response.json(
      { ok: true, runtime: 'node', relay: true },
      { headers: { 'Cache-Control': 'no-store' } },
    ),
  );
}

export function OPTIONS(req: NextRequest) {
  return relayOptionsResponse(req);
}
