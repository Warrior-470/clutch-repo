import { NextRequest, NextResponse } from 'next/server';
import {
  getPublishRuntime,
  isSecurePublishRequest,
  publishJsonError,
  publishUnavailableResponse,
} from '@/lib/server/publish/config';
import { sha256Base64Url } from '@/lib/server/publish/crypto';
import {
  PUBLISH_OAUTH_COOKIE,
  PUBLISH_OAUTH_MAX_AGE_SECONDS,
  createPublishOAuthState,
  sealPublishOAuthState,
} from '@/lib/server/publish/oauth-state';
import {
  buildPublishAuthorizeUrl,
  buildPublishRedirectUri,
  findConfiguredPublishProvider,
} from '@/lib/server/publish/providers';
import { resolvePublishWorkspace } from '@/lib/server/publish/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> },
) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.tokenKey) {
    return publishUnavailableResponse(publishRuntime);
  }

  const { provider: providerParam } = await context.params;
  const provider = findConfiguredPublishProvider(publishRuntime.providers, providerParam);
  if (!provider) return publishJsonError('That publish provider is not available.', 404);
  const workspace = await resolvePublishWorkspace(req);
  if (!workspace.ok) return workspace.response;

  let redirectUri: string;
  try {
    redirectUri = buildPublishRedirectUri(
      req.nextUrl,
      provider.id,
      publishRuntime.redirectBase,
    );
  } catch {
    console.error('[publish] invalid PUBLISH_REDIRECT_BASE');
    return publishJsonError('Publishing is not configured correctly on this host.', 500);
  }

  const oauthState = createPublishOAuthState(
    provider.id,
    req.nextUrl.searchParams.get('returnTo'),
    workspace.workspaceId,
  );
  const codeChallenge = await sha256Base64Url(oauthState.verifier);
  const sealedState = await sealPublishOAuthState(oauthState, publishRuntime.tokenKey);
  const authorizeUrl = buildPublishAuthorizeUrl(provider.id, {
    clientId: provider.clientId,
    configId: provider.configId,
    redirectUri,
    state: oauthState.state,
    codeChallenge,
  });

  const response = new NextResponse(null, {
    status: 302,
    headers: {
      Location: authorizeUrl,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
  response.cookies.set(PUBLISH_OAUTH_COOKIE, sealedState, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecurePublishRequest(req) || redirectUri.startsWith('https://'),
    path: '/api/publish/oauth',
    maxAge: PUBLISH_OAUTH_MAX_AGE_SECONDS,
  });
  return response;
}
