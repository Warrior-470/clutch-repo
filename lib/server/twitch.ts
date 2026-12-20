import { isWorkersRuntime } from './runtime';

const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const DEFAULT_TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const PLAYBACK_TOKEN_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const REQUEST_TIMEOUT_MS = 12_000;
const CACHE_MAX_ACTIVE_MS = 5 * 60 * 1000;
const CACHE_DEFAULT_MS = 2 * 60 * 1000;
const CACHE_EXPIRY_MARGIN_MS = 2 * 60 * 1000 + 15_000;
const MAX_CACHE_ENTRIES = 32;
const FALLBACK_HINT = "Paste the stream's HLS link in the Stream URL tab instead.";

/** Twitch's HLS edge expects a normal browser user agent. */
export const TWITCH_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type TwitchLookupStage = 'gql' | 'user' | 'token' | 'playlist' | 'unexpected';

export class TwitchError extends Error {
  status: number;
  /** True when retrying cannot help: the channel does not exist or is offline. */
  final: boolean;
  stage: TwitchLookupStage;

  constructor(
    status: number,
    message: string,
    final = false,
    stage: TwitchLookupStage = 'unexpected',
  ) {
    super(message);
    this.name = 'TwitchError';
    this.status = status;
    this.final = final;
    this.stage = stage;
  }
}

export interface TwitchPlayback {
  channel: string;
  displayName: string;
  streamTitle?: string;
  /** Signed HLS master playlist. It is tied to a short-lived Twitch token. */
  url: string;
  /** Time in ms when the playback token expires, when Twitch reports it. */
  expiresAt?: number;
}

export interface TwitchLookupHealth {
  ok: boolean;
  consecutiveFailures: number;
  totalFailures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailureStage: TwitchLookupStage | null;
  lookups: number;
  cacheHits: number;
  coalesced: number;
  cachedChannels: number;
}

interface PlaybackToken {
  value: string;
  signature: string;
}

interface UserInfoResult {
  errors?: Array<{ message?: string }>;
  data?: {
    user?: {
      displayName?: string;
      stream?: { title?: string; game?: { name?: string } | null } | null;
    } | null;
  } | null;
}

interface TokenResult {
  data?: { streamPlaybackAccessToken?: Partial<PlaybackToken> | null } | null;
}

interface CachedPlayback {
  result: TwitchPlayback;
  until: number;
}

interface TwitchLookupState {
  cache: Map<string, CachedPlayback>;
  pending: Map<string, Promise<TwitchPlayback>>;
  stats: {
    lookups: number;
    cacheHits: number;
    coalesced: number;
    consecutiveFailures: number;
    totalFailures: number;
    lastSuccessAt: number | null;
    lastFailureAt: number | null;
    lastFailureStage: TwitchLookupStage | null;
  };
}

const LOOKUP_STATE_KEY = '__clutchTwitchLookupState';
const SHARED_CACHE_PREFIX = 'clutch-twitch-playback/v1/';

interface SharedPlaybackRecord {
  url?: unknown;
  displayName?: unknown;
  streamTitle?: unknown;
  expiresAt?: unknown;
  until?: unknown;
}

interface SharedPlaybackStore {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
}

async function sharedPlaybackStore(): Promise<SharedPlaybackStore | null> {
  if (!isWorkersRuntime()) return null;
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const context = await getCloudflareContext({ async: true });
    return (
      (context.env as unknown as { NEXT_INC_CACHE_R2_BUCKET?: SharedPlaybackStore })
        .NEXT_INC_CACHE_R2_BUCKET ?? null
    );
  } catch {
    return null;
  }
}

function sharedPlaybackKey(channel: string): string {
  return `${SHARED_CACHE_PREFIX}${encodeURIComponent(channel)}.json`;
}

function isTwitchPlaybackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      /(^|\.)(ttvnw\.net|twitch\.tv|jtvnw\.net)$/i.test(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** One Twitch playback link is shared through R2 so viewers reuse it across edge isolates. */
async function readSharedPlayback(
  channel: string,
  now: number,
): Promise<{ result: TwitchPlayback; until: number } | null> {
  const store = await sharedPlaybackStore();
  if (!store) return null;
  try {
    const object = await store.get(sharedPlaybackKey(channel));
    if (!object) return null;
    const data = JSON.parse(await object.text()) as SharedPlaybackRecord;
    const until = Number(data.until);
    if (!Number.isFinite(until) || until <= now) return null;
    if (typeof data.url !== 'string' || !isTwitchPlaybackUrl(data.url)) return null;
    if (typeof data.displayName !== 'string' || !data.displayName) return null;
    const expiresAt = Number(data.expiresAt);
    return {
      result: {
        channel,
        displayName: data.displayName,
        streamTitle:
          typeof data.streamTitle === 'string' && data.streamTitle ? data.streamTitle : undefined,
        url: data.url,
        expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : undefined,
      },
      until,
    };
  } catch {
    return null;
  }
}

async function writeSharedPlayback(
  channel: string,
  result: TwitchPlayback,
  until: number,
): Promise<void> {
  const store = await sharedPlaybackStore();
  if (!store) return;
  try {
    await store.put(sharedPlaybackKey(channel), JSON.stringify({ ...result, until }));
  } catch {
    // The in-memory cache still works when shared storage is unavailable.
  }
}

function lookupState(): TwitchLookupState {
  const host = globalThis as unknown as Record<string, TwitchLookupState | undefined>;
  let state = host[LOOKUP_STATE_KEY];
  if (!state) {
    state = {
      cache: new Map(),
      pending: new Map(),
      stats: {
        lookups: 0,
        cacheHits: 0,
        coalesced: 0,
        consecutiveFailures: 0,
        totalFailures: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastFailureStage: null,
      },
    };
    host[LOOKUP_STATE_KEY] = state;
  }
  return state;
}

/** Returns counters for the in-process Twitch lookup and its playback cache. */
export function getTwitchLookupHealth(): TwitchLookupHealth {
  const state = lookupState();
  const now = Date.now();
  for (const [channel, entry] of state.cache) {
    if (entry.until <= now) state.cache.delete(channel);
  }
  const stats = state.stats;
  return {
    ok: stats.consecutiveFailures === 0,
    consecutiveFailures: stats.consecutiveFailures,
    totalFailures: stats.totalFailures,
    lastSuccessAt: stats.lastSuccessAt,
    lastFailureAt: stats.lastFailureAt,
    lastFailureStage: stats.lastFailureStage,
    lookups: stats.lookups,
    cacheHits: stats.cacheHits,
    coalesced: stats.coalesced,
    cachedChannels: state.cache.size,
  };
}

function twitchClientId(): string {
  return process.env.TWITCH_CLIENT_ID?.trim() || DEFAULT_TWITCH_CLIENT_ID;
}

function recordSuccess(): void {
  const stats = lookupState().stats;
  const previousFailures = stats.consecutiveFailures;
  stats.consecutiveFailures = 0;
  stats.lastSuccessAt = Date.now();
  if (previousFailures > 0) {
    console.info(`[twitch] playback lookup recovered after ${previousFailures} failed lookups`);
  }
}

function recordFailure(stage: TwitchLookupStage): void {
  const stats = lookupState().stats;
  stats.consecutiveFailures += 1;
  stats.totalFailures += 1;
  stats.lastFailureAt = Date.now();
  stats.lastFailureStage = stage;
  console.warn(
    `[twitch] playback lookup failed: stage=${stage}, consecutive=${stats.consecutiveFailures}`,
  );
}

async function twitchGql<T>(
  body: unknown,
  stage: Extract<TwitchLookupStage, 'gql' | 'user' | 'token'>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(TWITCH_GQL_URL, {
      method: 'POST',
      headers: {
        'Client-ID': twitchClientId(),
        'Content-Type': 'application/json',
        'User-Agent': TWITCH_USER_AGENT,
        Origin: 'https://www.twitch.tv',
        Referer: 'https://www.twitch.tv/',
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new TwitchError(
      504,
      `Could not reach Twitch. Check the connection and try again. ${FALLBACK_HINT}`,
      false,
      stage,
    );
  }
  if (!response.ok) {
    throw new TwitchError(
      502,
      `Twitch did not answer. Try again in a moment. ${FALLBACK_HINT}`,
      false,
      stage,
    );
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new TwitchError(
      502,
      `Twitch sent an answer Clutch could not read. ${FALLBACK_HINT}`,
      false,
      stage,
    );
  }
}

async function fetchPlaybackToken(channel: string): Promise<PlaybackToken> {
  const primary = await twitchGql<TokenResult>(
    {
      operationName: 'PlaybackAccessToken',
      variables: {
        isLive: true,
        login: channel,
        isVod: false,
        vodID: '',
        playerType: 'site',
        platform: 'web',
      },
      extensions: {
        persistedQuery: { version: 1, sha256Hash: PLAYBACK_TOKEN_HASH },
      },
    },
    'token',
  );
  const token = primary.data?.streamPlaybackAccessToken;
  if (token?.value && token.signature) {
    return { value: token.value, signature: token.signature };
  }

  // The persisted query can be renamed by Twitch. The inline query is the fallback.
  const fallback = await twitchGql<TokenResult>(
    {
      query:
        'query($login:String!){streamPlaybackAccessToken(channelName:$login,params:{platform:"web",playerBackend:"mediaplayer",playerType:"site"}){value signature}}',
      variables: { login: channel },
    },
    'token',
  );
  const inline = fallback.data?.streamPlaybackAccessToken;
  if (inline?.value && inline.signature) {
    return { value: inline.value, signature: inline.signature };
  }
  throw new TwitchError(
    422,
    `Twitch did not allow playback for this channel. ${FALLBACK_HINT}`,
    false,
    'token',
  );
}

function tokenExpiresAt(token: PlaybackToken): number | undefined {
  try {
    const payload = JSON.parse(token.value) as { expires?: unknown };
    const seconds = Number(payload.expires);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  } catch {
    // Twitch may change the token format. The caller falls back to a fixed refresh interval.
  }
  return undefined;
}

function cacheDurationMs(result: TwitchPlayback, now: number): number {
  if (result.expiresAt && Number.isFinite(result.expiresAt)) {
    return Math.min(
      CACHE_MAX_ACTIVE_MS,
      result.expiresAt - CACHE_EXPIRY_MARGIN_MS - now,
    );
  }
  return CACHE_DEFAULT_MS;
}

function pruneCache(state: TwitchLookupState, now: number): void {
  for (const [channel, entry] of state.cache) {
    if (entry.until <= now) state.cache.delete(channel);
  }
  while (state.cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = state.cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    state.cache.delete(oldest);
  }
}

async function lookupTwitchPlayback(channel: string): Promise<TwitchPlayback> {
  const info = await twitchGql<UserInfoResult>(
    {
      query:
        'query($login:String!){user(login:$login){displayName stream{title game{name}}}}',
      variables: { login: channel },
    },
    'user',
  );
  if (info.errors) {
    throw new TwitchError(
      502,
      `Twitch's channel lookup failed. ${FALLBACK_HINT}`,
      false,
      'user',
    );
  }
  if (!info.data?.user) {
    throw new TwitchError(
      404,
      'Twitch channel not found. Check the channel name and try again.',
      true,
      'user',
    );
  }
  const user = info.data.user;
  if (!user.stream) {
    throw new TwitchError(
      422,
      'This Twitch channel is offline. Start the stream on Twitch, then try again.',
      true,
      'user',
    );
  }

  const token = await fetchPlaybackToken(channel);
  const params = new URLSearchParams({
    sig: token.signature,
    token: token.value,
    allow_source: 'true',
    allow_audio_only: 'false',
    playlist_include_framerate: 'true',
    supported_codecs: 'avc1',
    platform: 'web',
    player_backend: 'mediaplayer',
    player_type: 'site',
    p: String(Math.floor(1_000_000 + Math.random() * 8_000_000)),
  });
  const url = `https://usher.ttvnw.net/api/channel/hls/${channel}.m3u8?${params.toString()}`;

  let playlistOk = false;
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': TWITCH_USER_AGENT,
        Referer: 'https://player.twitch.tv/',
        Origin: 'https://player.twitch.tv',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.text();
    playlistOk = response.ok && body.includes('#EXTM3U');
  } catch {
    throw new TwitchError(
      504,
      `Could not read the Twitch stream playlist. Check the connection and try again. ${FALLBACK_HINT}`,
      false,
      'playlist',
    );
  }
  if (!playlistOk) {
    throw new TwitchError(
      422,
      `Twitch did not return a live stream for this channel. ${FALLBACK_HINT}`,
      false,
      'playlist',
    );
  }

  return {
    channel,
    displayName: user.displayName || channel,
    streamTitle: user.stream.title?.trim() || undefined,
    url,
    expiresAt: tokenExpiresAt(token),
  };
}

/**
 * Twitch has no official endpoint that returns an HLS URL. This uses the same
 * public web-player queries that open-source clients use, then checks that the
 * signed playlist really points at a live stream. Successful results are cached
 * until shortly before the playback token expires, and callers share a lookup
 * that is already in flight.
 */
export async function resolveTwitchPlayback(rawChannel: string): Promise<TwitchPlayback> {
  const channel = rawChannel.toLowerCase();
  const state = lookupState();
  const now = Date.now();

  const cached = state.cache.get(channel);
  if (cached) {
    if (cached.until > now) {
      state.stats.cacheHits += 1;
      return { ...cached.result };
    }
    state.cache.delete(channel);
  }

  const inFlight = state.pending.get(channel);
  if (inFlight) {
    state.stats.coalesced += 1;
    return inFlight.then((result) => ({ ...result }));
  }

  const shared = await readSharedPlayback(channel, now);
  if (shared) {
    state.stats.cacheHits += 1;
    pruneCache(state, now);
    state.cache.set(channel, { result: { ...shared.result }, until: shared.until });
    return { ...shared.result };
  }

  const pendingAfterShared = state.pending.get(channel);
  if (pendingAfterShared) {
    state.stats.coalesced += 1;
    return pendingAfterShared.then((result) => ({ ...result }));
  }

  state.stats.lookups += 1;
  const request = lookupTwitchPlayback(channel)
    .then(async (result) => {
      const finishedAt = Date.now();
      const ttl = cacheDurationMs(result, finishedAt);
      if (ttl > 1000) {
        pruneCache(state, finishedAt);
        state.cache.set(channel, { result: { ...result }, until: finishedAt + ttl });
        await writeSharedPlayback(channel, result, finishedAt + ttl);
      }
      recordSuccess();
      return result;
    })
    .catch((error: unknown): never => {
      const failure =
        error instanceof TwitchError
          ? error
          : new TwitchError(
              502,
              `Twitch sent an answer Clutch could not read. ${FALLBACK_HINT}`,
              false,
              'unexpected',
            );
      if (!failure.final) recordFailure(failure.stage);
      throw failure;
    })
    .finally(() => {
      state.pending.delete(channel);
    });
  state.pending.set(channel, request);
  return request.then((result) => ({ ...result }));
}
