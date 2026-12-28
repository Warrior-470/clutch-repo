import type { ClutchAuthUser } from '@/lib/auth';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
export const GOOGLE_LOGIN_SCOPES = ['openid', 'email', 'profile'] as const;

const MAX_AVATAR_URL_LENGTH = 512;

export class GoogleLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleLoginError';
  }
}

export interface GoogleAuthorizeInput {
  clientId: string;
  redirectUri: string;
  state: string;
}

/** Builds the Google OAuth consent URL for app login. */
export function buildGoogleAuthorizeUrl(input: GoogleAuthorizeInput): string {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_LOGIN_SCOPES.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

/** Uses GOOGLE_LOGIN_REDIRECT_BASE when set, otherwise the current request origin. */
export function buildGoogleRedirectUri(
  requestUrl: URL,
  redirectBase?: string | null,
): string {
  const callbackPath = '/api/auth/google/callback';
  const configured = redirectBase?.trim();
  if (!configured) return new URL(callbackPath, requestUrl.origin).toString();

  let base: URL;
  try {
    base = new URL(configured);
  } catch {
    throw new Error('GOOGLE_LOGIN_REDIRECT_BASE must be a full http(s) URL.');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('GOOGLE_LOGIN_REDIRECT_BASE must be a full http(s) URL.');
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  return `${base.origin}${basePath}${callbackPath}`;
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const payload = (await response.json()) as unknown;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface ExchangeGoogleCodeInput {
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  fetcher?: typeof fetch;
}

/** Trades a Google authorization code for a short-lived access token. */
export async function exchangeGoogleLoginCode(
  input: ExchangeGoogleCodeInput,
): Promise<string> {
  const fetcher = input.fetcher ?? fetch;
  const body = new URLSearchParams({
    code: input.code,
    client_id: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
    grant_type: 'authorization_code',
  });
  let response: Response;
  try {
    response = await fetcher(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
  } catch {
    throw new GoogleLoginError('Could not reach Google. Try again.');
  }
  const payload = await readJsonObject(response);
  if (!response.ok) {
    throw new GoogleLoginError('Google did not approve the login. Try again.');
  }
  const accessToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : '';
  if (!accessToken) {
    throw new GoogleLoginError('Google did not return a login token. Try again.');
  }
  return accessToken;
}

export function cleanGoogleAvatarUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_URL_LENGTH) return null;
  if (!/^https:\/\/[^\s"'<>]+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Reads the Google profile returned by OpenID Connect userinfo. */
export function parseGoogleLoginUser(payload: unknown): ClutchAuthUser | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const id = typeof record.sub === 'string' ? record.sub.trim() : '';
  const email = typeof record.email === 'string' ? record.email.trim().toLowerCase() : '';
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(id)) return null;
  if (record.email_verified !== true) return null;
  if (
    !email ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return null;
  }
  const rawName = typeof record.name === 'string' ? record.name.trim() : '';
  const displayName = (rawName || email).slice(0, 128);
  return {
    id,
    login: email,
    displayName,
    avatarUrl: cleanGoogleAvatarUrl(record.picture),
    provider: 'google',
  };
}

export interface FetchGoogleUserInput {
  accessToken: string;
  fetcher?: typeof fetch;
}

/** Reads the signed-in Google user profile. The token is not stored. */
export async function fetchGoogleLoginUser(
  input: FetchGoogleUserInput,
): Promise<ClutchAuthUser> {
  const fetcher = input.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(GOOGLE_USERINFO_URL, {
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
    });
  } catch {
    throw new GoogleLoginError('Could not reach Google. Try again.');
  }
  if (!response.ok) {
    throw new GoogleLoginError('Could not read your Google account. Try again.');
  }
  const payload = await readJsonObject(response);
  const user = parseGoogleLoginUser(payload);
  if (!user) {
    throw new GoogleLoginError('Could not read your Google account. Try again.');
  }
  return user;
}
