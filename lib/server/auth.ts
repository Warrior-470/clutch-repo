import type { NextRequest } from 'next/server';
import { readAuthRuntimeValues, type AuthRuntimeValues } from '@/lib/auth-env';
import {
  CLUTCH_SESSION_COOKIE,
  authUserProvider,
  isAuthUserAllowed,
  openClutchSession,
  sessionSecretFrom,
  type ClutchSession,
} from '@/lib/auth';
import { isWorkersRuntime } from './runtime';

export interface TwitchLoginValues {
  TWITCH_LOGIN_CLIENT_ID?: string;
  TWITCH_LOGIN_CLIENT_SECRET?: string;
  TWITCH_LOGIN_REDIRECT_BASE?: string;
  TWITCH_LOGIN_ALLOWLIST?: string;
  CLUTCH_SESSION_SECRET?: string;
  CLUTCH_ACCESS_PASSWORD?: string;
}

export interface TwitchLoginRuntime {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
  redirectBase: string | null;
  allowlist: string | null;
  sessionSecret: string | null;
}

export interface GoogleLoginValues {
  GOOGLE_LOGIN_CLIENT_ID?: string;
  GOOGLE_LOGIN_CLIENT_SECRET?: string;
  GOOGLE_LOGIN_REDIRECT_BASE?: string;
  GOOGLE_LOGIN_ALLOWLIST?: string;
  CLUTCH_SESSION_SECRET?: string;
  CLUTCH_ACCESS_PASSWORD?: string;
  TWITCH_LOGIN_CLIENT_SECRET?: string;
}

export interface GoogleLoginRuntime {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
  redirectBase: string | null;
  allowlist: string | null;
  sessionSecret: string | null;
}

export interface LoginRuntimes {
  twitch: TwitchLoginRuntime;
  google: GoogleLoginRuntime;
  enabled: boolean;
  sessionSecret: string | null;
}

/** Pure settings gate, separate from Workers bindings so it can be tested. */
export function resolveTwitchLoginSettings(values: TwitchLoginValues): TwitchLoginRuntime {
  const clientId = values.TWITCH_LOGIN_CLIENT_ID?.trim() || null;
  const clientSecret = values.TWITCH_LOGIN_CLIENT_SECRET?.trim() || null;
  const redirectBase = values.TWITCH_LOGIN_REDIRECT_BASE?.trim() || null;
  const allowlist = values.TWITCH_LOGIN_ALLOWLIST?.trim() || null;
  const sessionSecret = sessionSecretFrom(values);
  return {
    enabled: Boolean(clientId && clientSecret && sessionSecret),
    clientId,
    clientSecret,
    redirectBase,
    allowlist,
    sessionSecret,
  };
}

/** Pure settings gate for Google app login. */
export function resolveGoogleLoginSettings(values: GoogleLoginValues): GoogleLoginRuntime {
  const clientId = values.GOOGLE_LOGIN_CLIENT_ID?.trim() || null;
  const clientSecret = values.GOOGLE_LOGIN_CLIENT_SECRET?.trim() || null;
  const redirectBase = values.GOOGLE_LOGIN_REDIRECT_BASE?.trim() || null;
  const allowlist = values.GOOGLE_LOGIN_ALLOWLIST?.trim() || null;
  const sessionSecret = sessionSecretFrom(values);
  return {
    enabled: Boolean(clientId && clientSecret && sessionSecret),
    clientId,
    clientSecret,
    redirectBase,
    allowlist,
    sessionSecret,
  };
}

async function readBindingsEnv(): Promise<Record<string, unknown>> {
  if (!isWorkersRuntime()) return {};
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const context = await getCloudflareContext({ async: true });
    return (context.env ?? {}) as Record<string, unknown>;
  } catch (error) {
    console.error(
      '[auth] could not read Cloudflare bindings',
      error instanceof Error ? error.name : 'unknown',
    );
    return {};
  }
}

function readEnvValue(
  bindings: Record<string, unknown>,
  runtime: AuthRuntimeValues,
  key: keyof AuthRuntimeValues,
): string | undefined {
  const fromBindings = bindings[key];
  if (typeof fromBindings === 'string' && fromBindings.trim()) return fromBindings;
  const fromRuntime = runtime[key];
  if (typeof fromRuntime === 'string' && fromRuntime.trim()) return fromRuntime;
  return process.env[key];
}

/** Reads Twitch and Google login settings from every runtime env source. */
export async function getLoginRuntimes(): Promise<LoginRuntimes> {
  const bindings = await readBindingsEnv();
  const runtime = readAuthRuntimeValues();
  const value = (key: keyof AuthRuntimeValues) => readEnvValue(bindings, runtime, key);
  const twitch = resolveTwitchLoginSettings({
    TWITCH_LOGIN_CLIENT_ID: value('TWITCH_LOGIN_CLIENT_ID'),
    TWITCH_LOGIN_CLIENT_SECRET: value('TWITCH_LOGIN_CLIENT_SECRET'),
    TWITCH_LOGIN_REDIRECT_BASE: value('TWITCH_LOGIN_REDIRECT_BASE'),
    TWITCH_LOGIN_ALLOWLIST: value('TWITCH_LOGIN_ALLOWLIST'),
    CLUTCH_SESSION_SECRET: value('CLUTCH_SESSION_SECRET'),
    CLUTCH_ACCESS_PASSWORD: value('CLUTCH_ACCESS_PASSWORD'),
  });
  const google = resolveGoogleLoginSettings({
    GOOGLE_LOGIN_CLIENT_ID: value('GOOGLE_LOGIN_CLIENT_ID'),
    GOOGLE_LOGIN_CLIENT_SECRET: value('GOOGLE_LOGIN_CLIENT_SECRET'),
    GOOGLE_LOGIN_REDIRECT_BASE: value('GOOGLE_LOGIN_REDIRECT_BASE'),
    GOOGLE_LOGIN_ALLOWLIST: value('GOOGLE_LOGIN_ALLOWLIST'),
    CLUTCH_SESSION_SECRET: value('CLUTCH_SESSION_SECRET'),
    CLUTCH_ACCESS_PASSWORD: value('CLUTCH_ACCESS_PASSWORD'),
    TWITCH_LOGIN_CLIENT_SECRET: value('TWITCH_LOGIN_CLIENT_SECRET'),
  });
  const sessionSecret = twitch.sessionSecret ?? google.sessionSecret;
  return {
    twitch: { ...twitch, sessionSecret },
    google: { ...google, sessionSecret },
    enabled: twitch.enabled || google.enabled,
    sessionSecret,
  };
}

export async function getTwitchLoginRuntime(): Promise<TwitchLoginRuntime> {
  return (await getLoginRuntimes()).twitch;
}

export async function getGoogleLoginRuntime(): Promise<GoogleLoginRuntime> {
  return (await getLoginRuntimes()).google;
}

/** Reads and verifies a signed-in session, including provider state and allowlists. */
export async function getRequestSession(
  req: NextRequest,
  runtimes: LoginRuntimes,
): Promise<ClutchSession | null> {
  if (!runtimes.enabled || !runtimes.sessionSecret) return null;
  const token = req.cookies.get(CLUTCH_SESSION_COOKIE)?.value;
  if (!token) return null;
  const session = await openClutchSession(token, runtimes.sessionSecret);
  if (!session) return null;
  const provider = authUserProvider(session.user);
  if (provider === 'google' && !runtimes.google.enabled) return null;
  if (provider === 'twitch' && !runtimes.twitch.enabled) return null;
  if (
    !isAuthUserAllowed(session.user, {
      twitch: runtimes.twitch.allowlist,
      google: runtimes.google.allowlist,
    })
  ) {
    return null;
  }
  return session;
}

export function isSecureAuthRequest(req: NextRequest): boolean {
  if (req.nextUrl.protocol === 'https:') return true;
  const forwarded = (req.headers.get('x-forwarded-proto') ?? '').split(',')[0].trim();
  return forwarded.toLowerCase() === 'https';
}
