import { NextRequest } from 'next/server';
import { getLoginRuntimes, getRequestSession } from '@/lib/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const auth = await getLoginRuntimes();
  const session = await getRequestSession(req, auth);
  return Response.json(
    {
      user: session?.user ?? null,
      twitchLoginEnabled: auth.twitch.enabled,
      googleLoginEnabled: auth.google.enabled,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
