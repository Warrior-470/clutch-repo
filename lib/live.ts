import { MIN_CLIP_SECONDS } from './types';

/** Live capture is on, but the rolling live buffer and auto-clip stay off for now. */
export const LIVE_CAPTURE_ENABLED = true;
export const LIVE_BUFFER_ENABLED = false;

export const LIVE_WINDOW_OPTIONS = [15, 30, 45, 60, 90, 120] as const;
export const DEFAULT_LIVE_WINDOW_SECONDS = 30;
export const LIVE_MAX_SESSIONS = 3;
export const LIVE_MIN_CAPTURE_SECONDS = MIN_CLIP_SECONDS;
export const LIVE_MAX_WINDOW_SECONDS = 120;
export const LIVE_MAX_CAPTURE_SECONDS = LIVE_MAX_WINDOW_SECONDS;
export const LIVE_START_TIMEOUT_MS = 25_000;
export const LIVE_BUFFER_KEEP_SECONDS = LIVE_MAX_WINDOW_SECONDS + 30;
export const LIVE_AUTO_FALLBACK_SECONDS = 40;
export const LIVE_AUTO_COOLDOWN_SECONDS = 15;
export const LIVE_AUTO_SPIKE_DB = 6;
export const LIVE_AUTO_MAX_CLIPS = 12;
export const LIVE_AUTO_HISTORY_LIMIT = 6;
export const LOCAL_RELAY_PROBE_PARAM = 'probe';
export const LOCAL_RELAY_PROBE_MESSAGE = 'clutch-local-relay-ready';

const LIVE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'rtmp:', 'rtmps:']);
const TWITCH_CHANNEL_PATTERN = /^[a-z0-9_]{3,25}$/;
const TWITCH_RESERVED = new Set([
  'directory',
  'videos',
  'settings',
  'login',
  'signup',
  'downloads',
  'jobs',
  'turbo',
  'wallet',
  'drops',
  'inventory',
  'subscriptions',
  'friends',
  'messages',
  'search',
  'p',
  'popout',
  'embed',
  'products',
  'store',
  'legal',
  'security',
  'privacy',
  'terms',
  'logout',
  'following',
  'prime',
  'help',
]);

export interface TwitchChannelCheck {
  ok: true;
  channel: string;
}

export interface TwitchChannelError {
  ok: false;
  error: string;
}

/**
 * Accepts a Twitch channel name (with or without @) or a twitch.tv link and
 * returns the lowercase login used by the Twitch player and HLS endpoint.
 */
export function checkTwitchChannel(raw: unknown): TwitchChannelCheck | TwitchChannelError {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Enter a Twitch channel name.' };
  }
  let value = raw.trim();
  if (!value) return { ok: false, error: 'Enter a Twitch channel name.' };
  if (value.length > 300) {
    return { ok: false, error: 'That link is too long. Paste a Twitch channel name or a twitch.tv link.' };
  }

  if (/^(https?:)?\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value.startsWith('//') ? `https:${value}` : value);
    } catch {
      return { ok: false, error: 'Use a twitch.tv link or a Twitch channel name.' };
    }
    if (!/(^|\.)twitch\.tv$/i.test(parsed.hostname)) {
      return { ok: false, error: 'Use a twitch.tv link or a Twitch channel name.' };
    }
    value = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
  } else {
    value = value.replace(/^@/, '').split(/[?#/]/)[0] ?? '';
  }

  const channel = value.toLowerCase();
  if (!TWITCH_CHANNEL_PATTERN.test(channel) || TWITCH_RESERVED.has(channel)) {
    return {
      ok: false,
      error: 'Enter a Twitch channel name, like shroud, or a twitch.tv link.',
    };
  }
  return { ok: true, channel };
}

export function isLiveSessionId(value: unknown): value is string {
  return typeof value === 'string' && LIVE_ID_PATTERN.test(value);
}

export interface LiveUrlCheck {
  ok: true;
  url: string;
  title: string;
}

export interface LiveUrlError {
  ok: false;
  error: string;
}

/**
 * Checks a user-supplied stream URL before it reaches FFmpeg. The URL is only
 * stored on the server; the host name becomes the visible session title.
 */
export function checkLiveUrl(raw: unknown): LiveUrlCheck | LiveUrlError {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Paste a live stream URL first.' };
  }
  const value = raw.trim();
  if (!value) return { ok: false, error: 'Paste a live stream URL first.' };
  if (value.length > 2048) {
    return { ok: false, error: 'That URL is too long. Use a stream URL shorter than 2048 characters.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return {
      ok: false,
      error: 'Paste a live stream URL that starts with http://, https://, rtmp:// or rtmps://.',
    };
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return {
      ok: false,
      error: 'Use an http://, https://, rtmp:// or rtmps:// live stream URL.',
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'That URL does not have a host name.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Remove the username and password from the URL, then try again.' };
  }

  const host = parsed.hostname.replace(/^www\./i, '');
  return {
    ok: true,
    url: parsed.toString(),
    title: `Live on ${host}`,
  };
}

export function formatLiveWindow(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`;
}

export function normalizeLiveWindow(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_LIVE_WINDOW_SECONDS;
  return Math.min(
    LIVE_MAX_CAPTURE_SECONDS,
    Math.max(LIVE_MIN_CAPTURE_SECONDS, Math.round(value)),
  );
}
