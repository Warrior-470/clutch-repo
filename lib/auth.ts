const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const CLUTCH_SESSION_COOKIE = 'clutch_session';
export const TWITCH_OAUTH_COOKIE = 'clutch_twitch_oauth';
export const GOOGLE_OAUTH_COOKIE = 'clutch_google_oauth';
export const CLUTCH_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const TWITCH_OAUTH_MAX_AGE_SECONDS = 10 * 60;
export const GOOGLE_OAUTH_MAX_AGE_SECONDS = 10 * 60;

const SESSION_CONTEXT = 'clutch-session-v1';
const OAUTH_CONTEXT = 'clutch-twitch-oauth-v1';
const GOOGLE_OAUTH_CONTEXT = 'clutch-google-oauth-v1';
const MAX_COOKIE_LENGTH = 4096;

export type AuthProvider = 'twitch' | 'google';

export interface ClutchAuthUser {
  id: string;
  login: string;
  displayName: string;
  avatarUrl: string | null;
  provider?: AuthProvider;
}

export interface ClutchTwitchAccess {
  accessToken: string;
  refreshToken: string | null;
  scopes: string[];
}

export interface ClutchSession {
  user: ClutchAuthUser;
  expiresAt: number;
  twitchAccess?: ClutchTwitchAccess;
}

export interface TwitchOAuthState {
  state: string;
  returnTo: string;
  issuedAt: number;
}

export interface AuthSecretValues {
  CLUTCH_SESSION_SECRET?: string;
  CLUTCH_ACCESS_PASSWORD?: string;
  TWITCH_LOGIN_CLIENT_SECRET?: string;
  GOOGLE_LOGIN_CLIENT_SECRET?: string;
}

/** Uses a dedicated secret when set, then the existing host secrets. */
export function sessionSecretFrom(values: AuthSecretValues): string | null {
  for (const value of [
    values.CLUTCH_SESSION_SECRET,
    values.CLUTCH_ACCESS_PASSWORD,
    values.TWITCH_LOGIN_CLIENT_SECRET,
    values.GOOGLE_LOGIN_CLIENT_SECRET,
  ]) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/** Keeps redirects inside this site. Anything unusual falls back to the root page. */
export function normalizeReturnTo(value: unknown): string {
  if (typeof value !== 'string') return '/';
  const trimmed = value.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/api/') ||
    trimmed.startsWith('/login') ||
    trimmed.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.length > 300
  ) {
    return '/';
  }
  return trimmed;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  const standard = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function randomAuthToken(bytes = 32): string {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return base64UrlEncode(value);
}

function safeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export function authSafeEqualStrings(left: string, right: string): boolean {
  return safeEqualBytes(encoder.encode(left), encoder.encode(right));
}

/** Parses "alice, @bob" or emails into lower-case entries. Empty means no allowlist. */
export function parseLoginAllowlist(value: unknown): string[] | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value
    .split(/[\s,]+/)
    .map((entry) => entry.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
}

export function parseTwitchLoginAllowlist(value: unknown): string[] | null {
  return parseLoginAllowlist(value);
}

export function parseGoogleLoginAllowlist(value: unknown): string[] | null {
  return parseLoginAllowlist(value);
}

/** Empty allowlist allows every login. A set allowlist fails closed. */
export function isLoginAllowed(identity: string, allowlistValue: unknown): boolean {
  const allowlist = parseLoginAllowlist(allowlistValue);
  if (allowlist === null) return true;
  return allowlist.includes(identity.trim().replace(/^@/, '').toLowerCase());
}

export function isTwitchLoginAllowed(login: string, allowlistValue: unknown): boolean {
  return isLoginAllowed(login, allowlistValue);
}

export function isGoogleLoginAllowed(email: string, allowlistValue: unknown): boolean {
  return isLoginAllowed(email, allowlistValue);
}

export function authUserProvider(user: ClutchAuthUser): AuthProvider {
  return user.provider === 'google' ? 'google' : 'twitch';
}

/**
 * When no allowlist is set, every login is allowed. Once either allowlist is set,
 * each provider must have its own non-empty list and the user must be on it.
 */
export function isAuthUserAllowed(
  user: ClutchAuthUser,
  allowlists: { twitch?: unknown; google?: unknown },
): boolean {
  const twitchAllowlist = parseTwitchLoginAllowlist(allowlists.twitch);
  const googleAllowlist = parseGoogleLoginAllowlist(allowlists.google);
  if (twitchAllowlist === null && googleAllowlist === null) return true;
  const identity = user.login.trim().replace(/^@/, '').toLowerCase();
  if (authUserProvider(user) === 'google') {
    return googleAllowlist !== null && googleAllowlist.includes(identity);
  }
  return twitchAllowlist !== null && twitchAllowlist.includes(identity);
}

async function signPayload(body: string, secret: string, context: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${context}.${body}`));
  return new Uint8Array(signature);
}

async function sealPayload(payload: unknown, secret: string, context: string): Promise<string> {
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = await signPayload(body, secret, context);
  return `${body}.${base64UrlEncode(signature)}`;
}

async function openPayload(
  cookieValue: string | undefined,
  secret: string,
  context: string,
): Promise<Record<string, unknown> | null> {
  if (!cookieValue || cookieValue.length > MAX_COOKIE_LENGTH) return null;
  const separator = cookieValue.lastIndexOf('.');
  if (separator <= 0 || separator === cookieValue.length - 1) return null;
  const body = cookieValue.slice(0, separator);
  const signaturePart = cookieValue.slice(separator + 1);
  const signature = base64UrlDecode(signaturePart);
  if (!signature) return null;
  try {
    const expected = await signPayload(body, secret, context);
    if (!safeEqualBytes(signature, expected)) return null;
    const payloadBytes = base64UrlDecode(body);
    if (!payloadBytes) return null;
    const parsed = JSON.parse(decoder.decode(payloadBytes)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isShortText(value: unknown, maxLength = 128): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function cleanSessionToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\u0000-\u0020\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function parseSessionScopes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 20) return null;
  const scopes: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    const scope = entry.trim();
    if (!/^[a-z0-9:_-]{1,80}$/.test(scope) || scopes.includes(scope)) continue;
    scopes.push(scope);
  }
  return scopes;
}

export async function createClutchSession(
  user: ClutchAuthUser,
  secret: string,
  now = Date.now(),
  twitchAccess?: ClutchTwitchAccess,
): Promise<string> {
  const payload: Record<string, unknown> = {
    v: 1,
    sub: user.id,
    login: user.login,
    name: user.displayName,
    avatar: user.avatarUrl,
    exp: Math.floor(now / 1000) + CLUTCH_SESSION_MAX_AGE_SECONDS,
  };
  if (user.provider === 'google') {
    payload.provider = 'google';
  } else if (twitchAccess) {
    const accessToken = cleanSessionToken(twitchAccess.accessToken);
    const refreshToken =
      twitchAccess.refreshToken === null ? null : cleanSessionToken(twitchAccess.refreshToken);
    const scopes = parseSessionScopes(twitchAccess.scopes);
    if (accessToken && (twitchAccess.refreshToken === null || refreshToken) && scopes) {
      payload.twitch = { accessToken, refreshToken, scopes };
    }
  }
  return sealPayload(payload, secret, SESSION_CONTEXT);
}

export async function openClutchSession(
  cookieValue: string | undefined,
  secret: string,
  now = Date.now(),
): Promise<ClutchSession | null> {
  const record = await openPayload(cookieValue, secret, SESSION_CONTEXT);
  if (!record || record.v !== 1) return null;
  if (!isShortText(record.sub) || !isShortText(record.login) || !isShortText(record.name)) {
    return null;
  }
  if (record.avatar !== null && typeof record.avatar !== 'string') return null;
  if (
    typeof record.avatar === 'string' &&
    (record.avatar.length > 512 || !/^https:\/\//i.test(record.avatar))
  ) {
    return null;
  }
  if (typeof record.exp !== 'number' || !Number.isFinite(record.exp)) return null;
  if (
    record.provider !== undefined &&
    record.provider !== 'twitch' &&
    record.provider !== 'google'
  ) {
    return null;
  }
  const nowSeconds = Math.floor(now / 1000);
  if (record.exp <= nowSeconds) return null;
  if (record.exp > nowSeconds + CLUTCH_SESSION_MAX_AGE_SECONDS + 60) return null;
  let twitchAccess: ClutchTwitchAccess | undefined;
  if (record.twitch !== undefined) {
    if (record.provider === 'google' || !record.twitch || typeof record.twitch !== 'object') {
      return null;
    }
    const rawAccess = record.twitch as Record<string, unknown>;
    const accessToken = cleanSessionToken(rawAccess.accessToken);
    const refreshToken =
      rawAccess.refreshToken === null ? null : cleanSessionToken(rawAccess.refreshToken);
    const scopes = parseSessionScopes(rawAccess.scopes);
    if (!accessToken || (rawAccess.refreshToken !== null && !refreshToken) || !scopes) {
      return null;
    }
    twitchAccess = { accessToken, refreshToken, scopes };
  }
  const openedUser: ClutchAuthUser = {
    id: record.sub,
    login: record.login,
    displayName: record.name,
    avatarUrl: typeof record.avatar === 'string' ? record.avatar : null,
  };
  if (record.provider === 'google') openedUser.provider = 'google';
  return {
    user: openedUser,
    expiresAt: record.exp * 1000,
    ...(twitchAccess ? { twitchAccess } : {}),
  };
}

async function createOAuthState(
  state: string,
  returnTo: unknown,
  secret: string,
  context: string,
  now: number,
): Promise<string> {
  return sealPayload(
    {
      v: 1,
      state,
      returnTo: normalizeReturnTo(returnTo),
      iat: now,
    },
    secret,
    context,
  );
}

async function openOAuthState(
  cookieValue: string | undefined,
  secret: string,
  context: string,
  now: number,
): Promise<TwitchOAuthState | null> {
  const record = await openPayload(cookieValue, secret, context);
  if (!record || record.v !== 1) return null;
  if (!isShortText(record.state, 256)) return null;
  if (typeof record.iat !== 'number' || !Number.isFinite(record.iat)) return null;
  if (record.iat > now + 60_000 || now - record.iat > TWITCH_OAUTH_MAX_AGE_SECONDS * 1000) {
    return null;
  }
  return {
    state: record.state,
    returnTo: normalizeReturnTo(record.returnTo),
    issuedAt: record.iat,
  };
}

export async function createTwitchOAuthState(
  state: string,
  returnTo: unknown,
  secret: string,
  now = Date.now(),
): Promise<string> {
  return createOAuthState(state, returnTo, secret, OAUTH_CONTEXT, now);
}

export async function openTwitchOAuthState(
  cookieValue: string | undefined,
  secret: string,
  now = Date.now(),
): Promise<TwitchOAuthState | null> {
  return openOAuthState(cookieValue, secret, OAUTH_CONTEXT, now);
}

export async function createGoogleOAuthState(
  state: string,
  returnTo: unknown,
  secret: string,
  now = Date.now(),
): Promise<string> {
  return createOAuthState(state, returnTo, secret, GOOGLE_OAUTH_CONTEXT, now);
}

export async function openGoogleOAuthState(
  cookieValue: string | undefined,
  secret: string,
  now = Date.now(),
): Promise<TwitchOAuthState | null> {
  return openOAuthState(cookieValue, secret, GOOGLE_OAUTH_CONTEXT, now);
}
