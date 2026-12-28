import { cleanTwitchAvatarUrl } from './twitch-login';

export const TWITCH_FOLLOWED_CHANNELS_URL = 'https://api.twitch.tv/helix/channels/followed';
export const TWITCH_FOLLOWED_STREAMS_URL = 'https://api.twitch.tv/helix/streams/followed';
export const TWITCH_USERS_URL = 'https://api.twitch.tv/helix/users';
export const TWITCH_FOLLOWS_SCOPE = 'user:read:follows';
const MAX_FOLLOWED_PAGES = 20;
const MAX_LIVE_PAGES = 20;

export class TwitchFollowsError extends Error {
  /** Short, safe code for logs and responses. Never holds secrets. */
  readonly code: string;
  constructor(message: string, code = 'follows_unknown') {
    super(message);
    this.name = 'TwitchFollowsError';
    this.code = code;
  }
}

export interface TwitchFollowedChannel {
  id: string;
  login: string;
  displayName: string;
  followedAt: string | null;
}

export interface TwitchFollowedPage {
  channels: TwitchFollowedChannel[];
  cursor: string | null;
}

export interface TwitchFollowedStream {
  id: string;
  login: string;
  displayName: string;
  title: string;
  gameId: string;
  gameName: string;
  viewerCount: number;
  startedAt: string | null;
  thumbnailUrl: string | null;
}

export interface TwitchFollowedStreamPage {
  streams: TwitchFollowedStream[];
  cursor: string | null;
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

function readCursor(payload: object): string | null {
  const pagination = (payload as { pagination?: unknown }).pagination;
  const rawCursor =
    pagination && typeof pagination === 'object'
      ? (pagination as { cursor?: unknown }).cursor
      : undefined;
  return typeof rawCursor === 'string' && rawCursor.trim().length > 0 && rawCursor.length <= 512
    ? rawCursor
    : null;
}

function cleanThumbnailUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (!/^https:\/\/[^\s"'<>]+$/i.test(trimmed)) return null;
  return trimmed;
}

function shortText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

/** Keeps only safe channel fields from one Get Followed Channels page. */
export function parseTwitchFollowedPage(payload: unknown): TwitchFollowedPage {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TwitchFollowsError('Twitch returned an unexpected followed channels reply.', 'follows_response');
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new TwitchFollowsError('Twitch returned an unexpected followed channels reply.', 'follows_response');
  }
  const channels: TwitchFollowedChannel[] = [];
  const seen = new Set<string>();
  for (const raw of data.slice(0, 100)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = typeof record.broadcaster_id === 'string' ? record.broadcaster_id.trim() : '';
    const login =
      typeof record.broadcaster_login === 'string'
        ? record.broadcaster_login.trim().toLowerCase()
        : '';
    const displayName =
      typeof record.broadcaster_name === 'string' && record.broadcaster_name.trim()
        ? record.broadcaster_name.trim()
        : login;
    if (
      !/^[A-Za-z0-9_]{1,64}$/.test(id) ||
      !/^[a-z0-9_]{1,64}$/.test(login) ||
      seen.has(id)
    ) {
      continue;
    }
    const followedAtRaw =
      typeof record.followed_at === 'string' ? record.followed_at.trim() : '';
    const followedAt =
      followedAtRaw && followedAtRaw.length <= 64 ? followedAtRaw : null;
    seen.add(id);
    channels.push({
      id,
      login,
      displayName: displayName.slice(0, 128),
      followedAt,
    });
  }
  return { channels, cursor: readCursor(payload) };
}

/** Keeps only safe fields from one Get Followed Streams page. */
export function parseTwitchFollowedStreamPage(payload: unknown): TwitchFollowedStreamPage {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TwitchFollowsError('Twitch returned an unexpected followed streams reply.', 'follows_response');
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new TwitchFollowsError('Twitch returned an unexpected followed streams reply.', 'follows_response');
  }
  const streams: TwitchFollowedStream[] = [];
  const seen = new Set<string>();
  for (const raw of data.slice(0, 100)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = typeof record.user_id === 'string' ? record.user_id.trim() : '';
    const login =
      typeof record.user_login === 'string' ? record.user_login.trim().toLowerCase() : '';
    const displayName =
      typeof record.user_name === 'string' && record.user_name.trim()
        ? record.user_name.trim()
        : login;
    if (
      !/^[A-Za-z0-9_]{1,64}$/.test(id) ||
      !/^[a-z0-9_]{1,64}$/.test(login) ||
      seen.has(id)
    ) {
      continue;
    }
    const rawViewers = Number(record.viewer_count);
    const viewerCount = Number.isFinite(rawViewers) ? Math.max(0, Math.floor(rawViewers)) : 0;
    const startedAtRaw = typeof record.started_at === 'string' ? record.started_at.trim() : '';
    const startedAt = startedAtRaw && startedAtRaw.length <= 64 ? startedAtRaw : null;
    const gameId = typeof record.game_id === 'string' ? record.game_id.trim().slice(0, 64) : '';
    seen.add(id);
    streams.push({
      id,
      login,
      displayName: displayName.slice(0, 128),
      title: shortText(record.title, 200),
      gameId: /^[A-Za-z0-9_]{1,64}$/.test(gameId) ? gameId : '',
      gameName: shortText(record.game_name, 128),
      viewerCount,
      startedAt,
      thumbnailUrl: cleanThumbnailUrl(record.thumbnail_url),
    });
  }
  streams.sort((left, right) => {
    if (right.viewerCount !== left.viewerCount) return right.viewerCount - left.viewerCount;
    return left.displayName.localeCompare(right.displayName);
  });
  return { streams, cursor: readCursor(payload) };
}

async function fetchTwitchPages<T>(
  input: {
    url: string;
    accessToken: string;
    clientId: string;
    query: Record<string, string>;
    fetcher?: typeof fetch;
    maxPages: number;
  },
  readPage: (payload: unknown) => { items: T[]; cursor: string | null },
  idFor: (item: T) => string,
): Promise<T[]> {
  const fetcher = input.fetcher ?? fetch;
  const pages = Math.min(Math.max(Math.trunc(input.maxPages), 1), MAX_FOLLOWED_PAGES);
  const items: T[] = [];
  const seen = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < pages; page += 1) {
    const url = new URL(input.url);
    for (const [key, value] of Object.entries(input.query)) url.searchParams.set(key, value);
    if (cursor) url.searchParams.set('after', cursor);

    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          'Client-Id': input.clientId,
          Accept: 'application/json',
        },
        cache: 'no-store',
      });
    } catch {
      throw new TwitchFollowsError(
        'Could not reach Twitch to load your followed channels. Try again.',
        'follows_network',
      );
    }
    if (!response.ok) {
      if (response.status === 401) {
        throw new TwitchFollowsError(
          'Twitch did not accept the saved login. Log in with Twitch again.',
          'token_invalid',
        );
      }
      if (response.status === 403) {
        throw new TwitchFollowsError(
          'Twitch did not allow Clutch to read your followed channels. Log in with Twitch again.',
          'scope_missing',
        );
      }
      throw new TwitchFollowsError(
        'Could not load your followed channels. Try again.',
        `follows_${response.status}`,
      );
    }
    const parsed = readPage(await readJsonObject(response));
    for (const item of parsed.items) {
      const id = idFor(item);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(item);
    }
    if (!parsed.cursor || seenCursors.has(parsed.cursor)) break;
    seenCursors.add(parsed.cursor);
    cursor = parsed.cursor;
  }
  return items;
}

export interface FetchTwitchFollowedChannelsInput {
  accessToken: string;
  clientId: string;
  userId: string;
  fetcher?: typeof fetch;
  maxPages?: number;
}

/** Loads the signed-in user's followed Twitch channels, page by page. */
export async function fetchTwitchFollowedChannels(
  input: FetchTwitchFollowedChannelsInput,
): Promise<TwitchFollowedChannel[]> {
  return fetchTwitchPages(
    {
      url: TWITCH_FOLLOWED_CHANNELS_URL,
      accessToken: input.accessToken,
      clientId: input.clientId,
      query: { user_id: input.userId, first: '100' },
      fetcher: input.fetcher,
      maxPages: input.maxPages ?? MAX_FOLLOWED_PAGES,
    },
    (payload) => {
      const page = parseTwitchFollowedPage(payload);
      return { items: page.channels, cursor: page.cursor };
    },
    (channel) => channel.id,
  );
}

export interface FetchTwitchFollowedStreamsInput {
  accessToken: string;
  clientId: string;
  userId: string;
  fetcher?: typeof fetch;
  maxPages?: number;
}

/** Loads the signed-in user's live followed Twitch streams, sorted by viewers. */
export async function fetchTwitchFollowedStreams(
  input: FetchTwitchFollowedStreamsInput,
): Promise<TwitchFollowedStream[]> {
  const streams = await fetchTwitchPages(
    {
      url: TWITCH_FOLLOWED_STREAMS_URL,
      accessToken: input.accessToken,
      clientId: input.clientId,
      query: { user_id: input.userId, first: '100' },
      fetcher: input.fetcher,
      maxPages: input.maxPages ?? MAX_LIVE_PAGES,
    },
    (payload) => {
      const page = parseTwitchFollowedStreamPage(payload);
      return { items: page.streams, cursor: page.cursor };
    },
    (stream) => stream.id,
  );
  return streams.sort((left, right) => {
    if (right.viewerCount !== left.viewerCount) return right.viewerCount - left.viewerCount;
    return left.displayName.localeCompare(right.displayName);
  });
}

export interface FetchTwitchUserAvatarsInput {
  accessToken: string;
  clientId: string;
  userIds: string[];
  fetcher?: typeof fetch;
}

async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += limit) {
    const chunk = items.slice(index, index + limit);
    results.push(...(await Promise.all(chunk.map(mapper))));
  }
  return results;
}

/** Loads profile image URLs for followed channels in batches of 100. */
export async function fetchTwitchUserAvatars(
  input: FetchTwitchUserAvatarsInput,
): Promise<Map<string, string>> {
  const fetcher = input.fetcher ?? fetch;
  const ids = [...new Set(input.userIds.filter((id) => /^[A-Za-z0-9_]{1,64}$/.test(id)))];
  const batches: string[][] = [];
  for (let index = 0; index < ids.length; index += 100) {
    batches.push(ids.slice(index, index + 100));
  }
  const avatars = new Map<string, string>();
  const pages = await mapWithLimit(batches, 4, async (batch) => {
    const url = new URL(TWITCH_USERS_URL);
    for (const id of batch) url.searchParams.append('id', id);
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          'Client-Id': input.clientId,
          Accept: 'application/json',
        },
        cache: 'no-store',
      });
    } catch {
      throw new TwitchFollowsError(
        'Could not reach Twitch to load your followed channels. Try again.',
        'follows_network',
      );
    }
    if (!response.ok) {
      if (response.status === 401) {
        throw new TwitchFollowsError('Twitch did not accept the saved login.', 'token_invalid');
      }
      if (response.status === 403) {
        throw new TwitchFollowsError('Twitch did not allow reading channel profiles.', 'scope_missing');
      }
      throw new TwitchFollowsError('Could not load channel profiles.', `users_${response.status}`);
    }
    const payload = await readJsonObject(response);
    const data = payload && Array.isArray(payload.data) ? payload.data : [];
    return data
      .map((raw) => {
        if (!raw || typeof raw !== 'object') return null;
        const record = raw as Record<string, unknown>;
        const id = typeof record.id === 'string' ? record.id.trim() : '';
        const avatarUrl = cleanTwitchAvatarUrl(record.profile_image_url);
        if (!/^[A-Za-z0-9_]{1,64}$/.test(id) || !avatarUrl) return null;
        return { id, avatarUrl };
      })
      .filter((item): item is { id: string; avatarUrl: string } => item !== null);
  });
  for (const page of pages) {
    for (const entry of page) avatars.set(entry.id, entry.avatarUrl);
  }
  return avatars;
}
