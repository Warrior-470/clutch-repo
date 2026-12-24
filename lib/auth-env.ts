export interface AuthRuntimeValues {
  TWITCH_LOGIN_CLIENT_ID?: string;
  TWITCH_LOGIN_CLIENT_SECRET?: string;
  TWITCH_LOGIN_REDIRECT_BASE?: string;
  CLUTCH_SESSION_SECRET?: string;
  CLUTCH_ACCESS_PASSWORD?: string;
  CLUTCH_REQUIRE_AUTH?: string;
  CLUTCH_ACCESS_USER?: string;
}

const CLOUDFLARE_CONTEXT_SYMBOL = Symbol.for('__cloudflare-context__');

interface CloudflareContextLike {
  env?: Record<string, unknown>;
}

function cloudflareRuntimeEnv(): Record<string, unknown> {
  try {
    const context = (globalThis as unknown as Record<symbol, CloudflareContextLike | undefined>)[
      CLOUDFLARE_CONTEXT_SYMBOL
    ];
    const env = context?.env;
    if (env && typeof env === 'object') return env;
  } catch {
    // Not in a Cloudflare request context, for example on a local Node server.
  }
  return {};
}

function readString(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads auth settings from the current Sites/Cloudflare request env first,
 * then falls back to process.env. This picks up settings added in Sites at
 * runtime, even when the build did not know about them.
 */
export function readAuthRuntimeValues(
  processEnv: Record<string, string | undefined> = process.env,
): AuthRuntimeValues {
  const runtimeEnv = cloudflareRuntimeEnv();
  const pick = (key: keyof AuthRuntimeValues): string | undefined => {
    const fromRuntime = readString(runtimeEnv, key);
    if (fromRuntime !== undefined) return fromRuntime;
    return readString(processEnv, key);
  };
  return {
    TWITCH_LOGIN_CLIENT_ID: pick('TWITCH_LOGIN_CLIENT_ID'),
    TWITCH_LOGIN_CLIENT_SECRET: pick('TWITCH_LOGIN_CLIENT_SECRET'),
    TWITCH_LOGIN_REDIRECT_BASE: pick('TWITCH_LOGIN_REDIRECT_BASE'),
    CLUTCH_SESSION_SECRET: pick('CLUTCH_SESSION_SECRET'),
    CLUTCH_ACCESS_PASSWORD: pick('CLUTCH_ACCESS_PASSWORD'),
    CLUTCH_REQUIRE_AUTH: pick('CLUTCH_REQUIRE_AUTH'),
    CLUTCH_ACCESS_USER: pick('CLUTCH_ACCESS_USER'),
  };
}
