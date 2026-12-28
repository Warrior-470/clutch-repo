export const TWITCH_FOLLOWED_CHANNELS_URL = 'https://api.twitch.tv/helix/channels/followed';
export const TWITCH_FOLLOWS_SCOPE = 'user:read:follows';
const MAX_FOLLOWED_PAGES = 20;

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

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const payload = (await response.json()) as unknown;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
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
  const pagination = (payload as { pagination?: unknown }).pagination;
  const rawCursor =
    pagination && typeof pagination === 'object'
      ? (pagination as { cursor?: unknown }).cursor
      : undefined;
  const cursor =
    typeof rawCursor === 'string' &&
    rawCursor.trim().length > 0 &&
    rawCursor.length <= 512
      ? rawCursor
      : null;
  return { channels, cursor };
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
  const fetcher = input.fetcher ?? fetch;
  const maxPages = Math.min(
    Math.max(Math.trunc(input.maxPages ?? MAX_FOLLOWED_PAGES), 1),
    MAX_FOLLOWED_PAGES,
  );
  const channels: TwitchFollowedChannel[] = [];
  const seen = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const url = new URL(TWITCH_FOLLOWED_CHANNELS_URL);
    url.searchParams.set('user_id', input.userId);
    url.searchParams.set('first', '100');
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
    const parsed = parseTwitchFollowedPage(await readJsonObject(response));
    for (const channel of parsed.channels) {
      if (seen.has(channel.id)) continue;
      seen.add(channel.id);
      channels.push(channel);
    }
    if (!parsed.cursor || seenCursors.has(parsed.cursor)) break;
    seenCursors.add(parsed.cursor);
    cursor = parsed.cursor;
  }
  return channels;
}
