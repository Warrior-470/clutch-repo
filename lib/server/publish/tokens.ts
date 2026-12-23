import { getPublishProviderLabel, type PublishProviderId } from '@/lib/publish';
import type { PublishRuntime } from './config';
import { decryptToken, encryptToken } from './crypto';
import {
  PublishOAuthError,
  findConfiguredPublishProvider,
  hasPublishProviderScopes,
  refreshPublishProviderToken,
} from './providers';
import {
  getPublishAccountTokens,
  updatePublishAccountTokens,
  type PublishDb,
} from './store';

/** Refresh a little before expiry so a request does not race the token lifetime. */
export const PUBLISH_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

export type PublishTokenErrorCode = 'reauth_required' | 'refresh_failed' | 'not_available';

export class PublishTokenError extends Error {
  readonly code: PublishTokenErrorCode;

  constructor(message: string, code: PublishTokenErrorCode) {
    super(message);
    this.name = 'PublishTokenError';
    this.code = code;
  }
}

export interface PublishAccessToken {
  accountId: string;
  provider: PublishProviderId;
  accessToken: string;
  expiresAt: number | null;
  refreshed: boolean;
}

export interface PublishAccessTokenInput {
  db: PublishDb;
  runtime: Pick<PublishRuntime, 'tokenKey' | 'providers'>;
  workspaceId: string;
  accountId: string;
  fetcher?: typeof fetch;
  now?: number;
  /** Refreshes even when the stored expiry is still in the future (for example after a 401). */
  forceRefresh?: boolean;
}

async function decryptStoredToken(cipher: string, tokenKey: string): Promise<string> {
  try {
    return await decryptToken(cipher, tokenKey);
  } catch {
    throw new PublishTokenError(
      'The connected account could not be opened. Connect it again.',
      'reauth_required',
    );
  }
}

/**
 * Returns a usable access token for a connected account.
 * Expired or nearly expired tokens are refreshed with the stored refresh token
 * and the new encrypted tokens are written back to D1.
 */
export async function getPublishAccessToken({
  db,
  runtime,
  workspaceId,
  accountId,
  fetcher,
  now = Date.now(),
  forceRefresh = false,
}: PublishAccessTokenInput): Promise<PublishAccessToken> {
  const record = await getPublishAccountTokens(db, workspaceId, accountId);
  if (!record) {
    throw new PublishTokenError(
      'The connected account was not found. Connect it again.',
      'reauth_required',
    );
  }
  const tokenKey = runtime.tokenKey;
  if (!tokenKey) {
    throw new PublishTokenError('Publishing is not set up on this host yet.', 'not_available');
  }

  const accessToken = await decryptStoredToken(record.accessTokenCipher, tokenKey);
  const needsRefresh =
    forceRefresh ||
    (record.tokenExpiresAt !== null
      ? record.tokenExpiresAt - now <= PUBLISH_TOKEN_REFRESH_MARGIN_MS
      : Boolean(record.refreshTokenCipher));
  if (!needsRefresh) {
    return {
      accountId: record.id,
      provider: record.provider,
      accessToken,
      expiresAt: record.tokenExpiresAt,
      refreshed: false,
    };
  }

  const label = getPublishProviderLabel(record.provider);
  if (!record.refreshTokenCipher) {
    throw new PublishTokenError(
      `The ${label} connection expired. Connect the account again.`,
      'reauth_required',
    );
  }
  const refreshToken = await decryptStoredToken(record.refreshTokenCipher, tokenKey);

  const provider = findConfiguredPublishProvider(runtime.providers, record.provider);
  if (!provider) {
    throw new PublishTokenError('Publishing is not set up on this host yet.', 'not_available');
  }

  let refreshed;
  try {
    refreshed = await refreshPublishProviderToken(record.provider, {
      refreshToken,
      clientId: provider.clientId,
      clientSecret: provider.clientSecret,
      fetcher,
      now,
    });
  } catch (error) {
    if (error instanceof PublishOAuthError) {
      throw new PublishTokenError(
        error.message,
        error.code === 'reauth_required' ? 'reauth_required' : 'refresh_failed',
      );
    }
    throw new PublishTokenError(
      `Could not refresh the ${label} connection. Try again.`,
      'refresh_failed',
    );
  }

  if (
    refreshed.scopes.length > 0 &&
    !hasPublishProviderScopes(record.provider, refreshed.scopes)
  ) {
    throw new PublishTokenError(
      `${label} access was reduced. Connect the account again.`,
      'reauth_required',
    );
  }

  let updated: boolean;
  try {
    const accessTokenCipher = await encryptToken(refreshed.accessToken, tokenKey);
    const refreshTokenCipher = refreshed.refreshToken
      ? await encryptToken(refreshed.refreshToken, tokenKey)
      : null;
    updated = await updatePublishAccountTokens(db, {
      workspaceId,
      accountId: record.id,
      accessTokenCipher,
      refreshTokenCipher,
      tokenExpiresAt: refreshed.expiresAt,
      scopes: refreshed.scopes.length > 0 ? refreshed.scopes : null,
      now,
    });
  } catch {
    throw new PublishTokenError(
      `Could not save the refreshed ${label} connection. Try again.`,
      'refresh_failed',
    );
  }
  if (!updated) {
    throw new PublishTokenError(
      'The connected account was not found. Connect it again.',
      'reauth_required',
    );
  }

  return {
    accountId: record.id,
    provider: record.provider,
    accessToken: refreshed.accessToken,
    expiresAt: refreshed.expiresAt,
    refreshed: true,
  };
}
