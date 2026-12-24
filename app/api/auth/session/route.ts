import { NextRequest } from 'next/server';
import { CLUTCH_SESSION_COOKIE, openClutchSession } from '@/lib/auth';
import { getTwitchLoginRuntime } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const auth = await getTwitchLoginRuntime();
  const token = req.cookies.get(CLUTCH_SESSION_COOKIE)?.value;
  const session =
    auth.sessionSecret && token ? await openClutchSession(token, auth.sessionSecret) : null;
  return Response.json(
    {
      user: session?.user ?? null,
      twitchLoginEnabled: auth.enabled,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
