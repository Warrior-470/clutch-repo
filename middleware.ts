import { NextResponse, type NextRequest } from 'next/server';

// Next 16.5.3 returns empty 200 responses from proxy.ts with `next start`.
// Keep middleware.ts until the proxy path works in production builds.

async function safeEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(left)),
    crypto.subtle.digest('SHA-256', encoder.encode(right)),
  ]);
  const leftBytes = new Uint8Array(leftHash);
  const rightBytes = new Uint8Array(rightHash);
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) {
    difference |= leftBytes[index] ^ rightBytes[index];
  }
  return difference === 0;
}

function unauthorized(request: NextRequest): NextResponse {
  const isApi = request.nextUrl.pathname.startsWith('/api/');
  return new NextResponse(isApi ? JSON.stringify({ error: 'Authentication required.' }) : 'Authentication required.', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="Clutch", charset="UTF-8"',
      'Content-Type': isApi ? 'application/json' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      Vary: 'Authorization',
    },
  });
}

function isRepeatAsset(pathname: string): boolean {
  return pathname.startsWith('/demo/') || pathname.startsWith('/fonts/');
}

function passThrough(request: NextRequest): NextResponse {
  const response = NextResponse.next();
  if (isRepeatAsset(request.nextUrl.pathname)) {
    response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  }
  return response;
}

function allowed(request: NextRequest): NextResponse {
  const response = NextResponse.next();
  response.headers.set('Vary', 'Authorization');
  response.headers.set(
    'Cache-Control',
    isRepeatAsset(request.nextUrl.pathname)
      ? 'public, max-age=31536000, immutable'
      : 'private, no-store',
  );
  return response;
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  if (request.nextUrl.pathname === '/api/health') return NextResponse.next();

  const expectedPassword = process.env.CLUTCH_ACCESS_PASSWORD;
  const requireAuth = process.env.CLUTCH_REQUIRE_AUTH === '1' || process.env.CLUTCH_REQUIRE_AUTH === 'true';
  if (!expectedPassword) {
    return requireAuth ? unauthorized(request) : passThrough(request);
  }

  const expectedUser = process.env.CLUTCH_ACCESS_USER?.trim() || 'clutch';
  const match = /^Basic\s+(.+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!match) return unauthorized(request);

  let decoded: string;
  try {
    const binary = atob(match[1]);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return unauthorized(request);
  }

  const separator = decoded.indexOf(':');
  if (separator < 0) return unauthorized(request);

  const user = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  if (!(await safeEqual(user, expectedUser)) || !(await safeEqual(password, expectedPassword))) {
    return unauthorized(request);
  }
  return allowed(request);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|icon.svg).*)'],
};
