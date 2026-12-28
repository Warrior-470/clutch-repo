import type { ClutchAuthUser } from '@/lib/auth';

export const TWITCH_AUTHORIZE_URL = 'https://id.twitch.tv/oauth2/authorize';
export const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
export const TWITCH_USERS_URL = 'https://api.twitch.tv/helix/users';
export const TWITCH_LOGIN_SCOPES = ['user:read:email', 'user:read:follows'] as const;

const MAX_AVATAR_URL_LENGTH = 512;

export class TwitchLoginError extends Error {
  /** Short, safe code for logs and the login page. Never holds secrets. */
  readonly code: string;
  constructor(message: string, code = 'unknown') {
    super(message);
    this.name = 'TwitchLoginError';
    this.code = code;
  }
}

/** Maps a Twitch token error payload to a short, safe code. */
export function tokenErrorCode(
  response: Response,
  payload: Record<string, unknown> | null,
): string {
  const message = typeof payload?.message === 'string' ? payload.message : '';
  const raw = `${message} ${typeof payload?.error === 'string' ? payload.error : ''}`.toLowerCase();
  if (raw.includes('invalid client') || raw.includes('client secret')) return 'client_secret';
  if (raw.includes('authorization code') || raw.includes('invalid code')) return 'code';
  if (raw.includes('scope')) return 'scope';
  if (raw.includes('redirect')) {
    const slug = message
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);
    return `redirect_uri_${slug || 'invalid'}`;
  }
  return `token_${response.status}`;
}

export interface TwitchAuthorizeInput {
  clientId: string;
  redirectUri: string;
  state: string;
}

/** Builds the Twitch OAuth consent URL for app login. */
export function buildTwitchAuthorizeUrl(input: TwitchAuthorizeInput): string {
  const url = new URL(TWITCH_AUTHORIZE_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', TWITCH_LOGIN_SCOPES.join(' '));
  url.searchParams.set('state', input.state);
  return url.toString();
}

/** Uses TWITCH_LOGIN_REDIRECT_BASE when set, otherwise the current request origin. */
export function buildTwitchRedirectUri(
  requestUrl: URL,
  redirectBase?: string | null,
): string {
  const callbackPath = '/api/auth/twitch/callback';
  const configured = redirectBase?.trim();
  if (!configured) return new URL(callbackPath, requestUrl.origin).toString();

  let base: URL;
  try {
    base = new URL(configured);
  } catch {
    throw new Error('TWITCH_LOGIN_REDIRECT_BASE must be a full http(s) URL.');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('TWITCH_LOGIN_REDIRECT_BASE must be a full http(s) URL.');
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

export interface ExchangeTwitchCodeInput {
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  fetcher?: typeof fetch;
}

export interface TwitchTokenSet {
  accessToken: string;
  refreshToken: string | null;
  scopes: string[];
}

function cleanTokenValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\u0000-\u0020\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function parseScopeList(value: unknown): string[] | null {
  const raw =
    typeof value === 'string'
      ? value.split(/\s+/)
      : Array.isArray(value)
        ? value
        : null;
  if (!raw) return null;
  const scopes: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const scope = entry.trim();
    if (!/^[a-z0-9:_-]{1,80}$/.test(scope) || scopes.includes(scope)) continue;
    scopes.push(scope);
  }
  return scopes;
}

/** Reads the token fields we keep from a Twitch token endpoint reply. */
export function parseTwitchTokenResponse(payload: unknown): TwitchTokenSet | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const accessToken = cleanTokenValue(record.access_token);
  if (!accessToken) return null;
  return {
    accessToken,
    refreshToken: cleanTokenValue(record.refresh_token),
    scopes: parseScopeList(record.scope ?? record.scopes) ?? [],
  };
}

/** Trades a Twitch authorization code for a user access token. */
export async function exchangeTwitchLoginCode(input: ExchangeTwitchCodeInput): Promise<TwitchTokenSet> {
  const fetcher = input.fetcher ?? fetch;
  const body = new URLSearchParams({
    client_id: input.clientId,
    client_secret: input.clientSecret,
    code: input.code,
    grant_type: 'authorization_code',
    redirect_uri: input.redirectUri,
  });
  let response: Response;
  try {
    response = await fetcher(TWITCH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
  } catch {
    throw new TwitchLoginError('Could not reach Twitch. Try again.', 'token_network');
  }
  const payload = await readJsonObject(response);
  if (!response.ok) {
    throw new TwitchLoginError(
      'Twitch did not approve the login. Try again.',
      tokenErrorCode(response, payload),
    );
  }
  const tokens = parseTwitchTokenResponse(payload);
  if (!tokens) {
    throw new TwitchLoginError('Twitch did not return a login token. Try again.', 'token_empty');
  }
  return tokens;
}

export interface RefreshTwitchLoginTokenInput {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  fetcher?: typeof fetch;
}

/** Renews a user access token when Twitch returns 401. */
export async function refreshTwitchLoginToken(
  input: RefreshTwitchLoginTokenInput,
): Promise<TwitchTokenSet> {
  const fetcher = input.fetcher ?? fetch;
  const body = new URLSearchParams({
    client_id: input.clientId,
    client_secret: input.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
  });
  let response: Response;
  try {
    response = await fetcher(TWITCH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
  } catch {
    throw new TwitchLoginError('Could not reach Twitch. Try again.', 'refresh_network');
  }
  const payload = await readJsonObject(response);
  if (!response.ok) {
    throw new TwitchLoginError(
      'Twitch did not renew the login. Log in with Twitch again.',
      'refresh_denied',
    );
  }
  const tokens = parseTwitchTokenResponse(payload);
  if (!tokens) {
    throw new TwitchLoginError('Twitch did not return a new login token.', 'refresh_empty');
  }
  return tokens;
}

export function cleanTwitchAvatarUrl(value: unknown): string | null {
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

/** Reads the Twitch user profile returned by Helix. */
export function parseTwitchLoginUser(payload: unknown): ClutchAuthUser | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length === 0) return null;
  const raw = data[0];
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const login = typeof record.login === 'string' ? record.login.trim().toLowerCase() : '';
  const displayName =
    typeof record.display_name === 'string' && record.display_name.trim()
      ? record.display_name.trim()
      : login;
  if (!/^[A-Za-z0-9_]{1,64}$/.test(id) || !/^[a-z0-9_]{1,64}$/.test(login)) return null;
  return {
    id,
    login,
    displayName: displayName.slice(0, 128),
    avatarUrl: cleanTwitchAvatarUrl(record.profile_image_url),
  };
}

export interface FetchTwitchUserInput {
  accessToken: string;
  clientId: string;
  fetcher?: typeof fetch;
}

/** Reads the signed-in Twitch user profile. The token is not stored. */
export async function fetchTwitchLoginUser(input: FetchTwitchUserInput): Promise<ClutchAuthUser> {
  const fetcher = input.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(TWITCH_USERS_URL, {
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'Client-Id': input.clientId,
        Accept: 'application/json',
      },
      cache: 'no-store',
    });
  } catch {
    throw new TwitchLoginError('Could not reach Twitch. Try again.', 'user_network');
  }
  if (!response.ok) {
    throw new TwitchLoginError(
      'Could not read your Twitch account. Try again.',
      `user_${response.status}`,
    );
  }
  const payload = await readJsonObject(response);
  const user = parseTwitchLoginUser(payload);
  if (!user) {
    throw new TwitchLoginError('Could not read your Twitch account. Try again.', 'user_profile');
  }
  return user;
}
