import { NextRequest, NextResponse } from 'next/server';
import { CLUTCH_SESSION_COOKIE } from '@/lib/auth';
import { isSecureAuthRequest } from '@/lib/server/auth';
import { isSameOriginRequest } from '@/lib/server/request';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json(
      { error: 'Cross-site sign out is not allowed.' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const response = NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  response.cookies.set(CLUTCH_SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureAuthRequest(req),
    path: '/',
    maxAge: 0,
  });
  return response;
}
