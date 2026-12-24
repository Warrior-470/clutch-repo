import type { NextRequest } from 'next/server';
import { sessionSecretFrom } from '@/lib/auth';
import { isWorkersRuntime } from './runtime';

export interface TwitchLoginValues {
  TWITCH_LOGIN_CLIENT_ID?: string;
  TWITCH_LOGIN_CLIENT_SECRET?: string;
  TWITCH_LOGIN_REDIRECT_BASE?: string;
  CLUTCH_SESSION_SECRET?: string;
  CLUTCH_ACCESS_PASSWORD?: string;
  TWITCH_CLIENT_SECRET?: string;
}

export interface TwitchLoginRuntime {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
  redirectBase: string | null;
  sessionSecret: string | null;
}

/** Pure settings gate, separate from Workers bindings so it can be tested. */
export function resolveTwitchLoginSettings(values: TwitchLoginValues): TwitchLoginRuntime {
  const clientId = values.TWITCH_LOGIN_CLIENT_ID?.trim() || null;
  const clientSecret = values.TWITCH_LOGIN_CLIENT_SECRET?.trim() || null;
  const redirectBase = values.TWITCH_LOGIN_REDIRECT_BASE?.trim() || null;
  const sessionSecret = sessionSecretFrom(values);
  return {
    enabled: Boolean(clientId && clientSecret && sessionSecret),
    clientId,
    clientSecret,
    redirectBase,
    sessionSecret,
  };
}

function readEnvValue(env: Record<string, unknown>, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' ? value : undefined;
}

/** Reads Twitch login settings from Workers bindings or local process env. */
export async function getTwitchLoginRuntime(): Promise<TwitchLoginRuntime> {
  let env: Record<string, unknown> = {};
  if (isWorkersRuntime()) {
    try {
      const { getCloudflareContext } = await import('@opennextjs/cloudflare');
      const context = await getCloudflareContext({ async: true });
      env = (context.env ?? {}) as Record<string, unknown>;
    } catch (error) {
      console.error(
        '[auth] could not read Cloudflare bindings',
        error instanceof Error ? error.name : 'unknown',
      );
    }
  }
  const value = (key: string): string | undefined => {
    const fromEnv = readEnvValue(env, key);
    return fromEnv !== undefined ? fromEnv : process.env[key];
  };
  return resolveTwitchLoginSettings({
    TWITCH_LOGIN_CLIENT_ID: value('TWITCH_LOGIN_CLIENT_ID'),
    TWITCH_LOGIN_CLIENT_SECRET: value('TWITCH_LOGIN_CLIENT_SECRET'),
    TWITCH_LOGIN_REDIRECT_BASE: value('TWITCH_LOGIN_REDIRECT_BASE'),
    CLUTCH_SESSION_SECRET: value('CLUTCH_SESSION_SECRET'),
    CLUTCH_ACCESS_PASSWORD: value('CLUTCH_ACCESS_PASSWORD'),
  });
}

export function isSecureAuthRequest(req: NextRequest): boolean {
  if (req.nextUrl.protocol === 'https:') return true;
  const forwarded = (req.headers.get('x-forwarded-proto') ?? '').split(',')[0].trim();
  return forwarded.toLowerCase() === 'https';
}
