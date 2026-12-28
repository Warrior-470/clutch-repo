import { NextRequest, NextResponse } from 'next/server';
import {
  PUBLISH_WORKSPACE_ID,
  getPublishRuntime,
  isSecurePublishRequest,
} from '@/lib/server/publish/config';
import { encryptToken, randomBase64Url } from '@/lib/server/publish/crypto';
import { buildPublishOAuthResultPage } from '@/lib/server/publish/oauth-page';
import {
  PUBLISH_OAUTH_COOKIE,
  openPublishOAuthState,
  safeEqualStrings,
} from '@/lib/server/publish/oauth-state';
import {
  PublishOAuthError,
  buildPublishRedirectUri,
  exchangePublishProviderCode,
  findConfiguredPublishProvider,
  getPublishScopeMessage,
  hasPublishProviderScopes,
} from '@/lib/server/publish/providers';
import { upsertPublishAccount } from '@/lib/server/publish/store';
import { resolvePublishWorkspace } from '@/lib/server/publish/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface OAuthPageOptions {
  ok: boolean;
  providerLabel?: string;
  message: string;
  returnTo: string;
  status: number;
  clearCookie: boolean;
}

function oauthPageResponse(req: NextRequest, options: OAuthPageOptions): NextResponse {
  const nonce = randomBase64Url(16);
  const html = buildPublishOAuthResultPage({
    ok: options.ok,
    providerLabel: options.providerLabel,
    message: options.message,
    returnTo: options.returnTo,
    nonce,
  });
  const response = new NextResponse(html, {
    status: options.status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
    },
  });
  if (options.clearCookie) {
    response.cookies.set(PUBLISH_OAUTH_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecurePublishRequest(req),
      path: '/api/publish/oauth',
      maxAge: 0,
    });
  }
  return response;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> },
) {
  const publishRuntime = await getPublishRuntime();
  if (!publishRuntime.enabled || !publishRuntime.tokenKey) {
    return oauthPageResponse(req, {
      ok: false,
      message:
        publishRuntime.reason === 'local'
          ? 'Publishing is only available in the hosted app.'
          : 'Publishing is not available on this host.',
      returnTo: '/',
      status: publishRuntime.reason === 'local' ? 404 : 503,
      clearCookie: false,
    });
  }

  const { provider: providerParam } = await context.params;
  const provider = findConfiguredPublishProvider(publishRuntime.providers, providerParam);
  if (!provider) {
    return oauthPageResponse(req, {
      ok: false,
      message: 'That publish provider is not available.',
      returnTo: '/',
      status: 404,
      clearCookie: true,
    });
  }
  const workspace = await resolvePublishWorkspace(req);
  if (!workspace.ok) {
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message: 'Sign in to use Publish.',
      returnTo: '/',
      status: 401,
      clearCookie: true,
    });
  }

  const savedState = await openPublishOAuthState(
    req.cookies.get(PUBLISH_OAUTH_COOKIE)?.value,
    publishRuntime.tokenKey,
  );
  if (!savedState || savedState.provider !== provider.id) {
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message: 'This connection link expired. Start again.',
      returnTo: '/',
      status: 400,
      clearCookie: true,
    });
  }

  const returnTo = savedState.returnTo;
  if ((savedState.workspaceId ?? PUBLISH_WORKSPACE_ID) !== workspace.workspaceId) {
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message: 'This connection link belongs to another sign-in. Start again.',
      returnTo,
      status: 400,
      clearCookie: true,
    });
  }
  const params = req.nextUrl.searchParams;
  const returnedState = params.get('state');
  const oauthError = params.get('error');
  if (!returnedState || !safeEqualStrings(returnedState, savedState.state)) {
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message: 'This connection link could not be verified. Start again.',
      returnTo,
      status: 400,
      clearCookie: true,
    });
  }
  if (oauthError) {
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message:
        oauthError === 'access_denied'
          ? `${provider.label} connection was cancelled.`
          : `${provider.label} did not approve the connection. Try again.`,
      returnTo,
      status: 400,
      clearCookie: true,
    });
  }

  const code = params.get('code');
  if (!code) {
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message: 'This connection link could not be verified. Start again.',
      returnTo,
      status: 400,
      clearCookie: true,
    });
  }

  if (!publishRuntime.db) {
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message: 'Publishing is not set up on this host yet.',
      returnTo,
      status: 503,
      clearCookie: true,
    });
  }

  try {
    const redirectUri = buildPublishRedirectUri(
      req.nextUrl,
      provider.id,
      publishRuntime.redirectBase,
    );
    const auth = await exchangePublishProviderCode(provider.id, {
      code,
      codeVerifier: savedState.verifier,
      redirectUri,
      clientId: provider.clientId,
      clientSecret: provider.clientSecret,
    });
    const { tokens, identity } = auth;
    if (!hasPublishProviderScopes(provider.id, tokens.scopes)) {
      throw new PublishOAuthError(getPublishScopeMessage(provider.id));
    }
    const now = Date.now();
    const accessTokenCipher = await encryptToken(tokens.accessToken, publishRuntime.tokenKey);
    const refreshTokenCipher = tokens.refreshToken
      ? await encryptToken(tokens.refreshToken, publishRuntime.tokenKey)
      : null;
    const account = await upsertPublishAccount(publishRuntime.db, {
      id: crypto.randomUUID(),
      workspaceId: workspace.workspaceId,
      provider: provider.id,
      providerAccountId: identity.providerAccountId,
      displayName: identity.displayName,
      handle: identity.handle,
      avatarUrl: identity.avatarUrl,
      accessTokenCipher,
      refreshTokenCipher,
      tokenExpiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      now,
    });

    return oauthPageResponse(req, {
      ok: true,
      providerLabel: provider.label,
      message: `Connected as ${account.displayName}. You can close this window and upload your clip.`,
      returnTo,
      status: 200,
      clearCookie: true,
    });
  } catch (error) {
    console.error(
      '[publish] oauth callback failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return oauthPageResponse(req, {
      ok: false,
      providerLabel: provider.label,
      message:
        error instanceof PublishOAuthError
          ? error.message
          : `Could not connect ${provider.label}. Try again.`,
      returnTo,
      status: 502,
      clearCookie: true,
    });
  }
}
