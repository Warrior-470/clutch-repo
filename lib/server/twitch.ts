const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const PLAYBACK_TOKEN_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const REQUEST_TIMEOUT_MS = 12_000;

/** Twitch's HLS edge expects a normal browser user agent. */
export const TWITCH_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class TwitchError extends Error {
  status: number;
  /** True when retrying cannot help: the channel does not exist or is offline. */
  final: boolean;

  constructor(status: number, message: string, final = false) {
    super(message);
    this.name = 'TwitchError';
    this.status = status;
    this.final = final;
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

async function twitchGql<T>(body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(TWITCH_GQL_URL, {
      method: 'POST',
      headers: {
        'Client-ID': TWITCH_CLIENT_ID,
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
    throw new TwitchError(504, 'Could not reach Twitch. Check the connection and try again.');
  }
  if (!response.ok) {
    throw new TwitchError(502, 'Twitch did not answer. Try again in a moment.');
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new TwitchError(502, 'Twitch sent an answer Clutch could not read. Try again.');
  }
}

async function fetchPlaybackToken(channel: string): Promise<PlaybackToken> {
  const primary = await twitchGql<TokenResult>({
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
  });
  const token = primary.data?.streamPlaybackAccessToken;
  if (token?.value && token.signature) {
    return { value: token.value, signature: token.signature };
  }

  // The persisted query can be renamed by Twitch. The inline query is the fallback.
  const fallback = await twitchGql<TokenResult>({
    query:
      'query($login:String!){streamPlaybackAccessToken(channelName:$login,params:{platform:"web",playerBackend:"mediaplayer",playerType:"site"}){value signature}}',
    variables: { login: channel },
  });
  const inline = fallback.data?.streamPlaybackAccessToken;
  if (inline?.value && inline.signature) {
    return { value: inline.value, signature: inline.signature };
  }
  throw new TwitchError(422, 'Twitch did not allow playback for this channel. Try again in a moment.');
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

/**
 * Twitch has no official endpoint that returns an HLS URL. This uses the same
 * public web-player queries that open-source clients use, then checks that the
 * signed playlist really points at a live stream.
 */
export async function resolveTwitchPlayback(rawChannel: string): Promise<TwitchPlayback> {
  const channel = rawChannel.toLowerCase();
  const info = await twitchGql<UserInfoResult>({
    query:
      'query($login:String!){user(login:$login){displayName stream{title game{name}}}}',
    variables: { login: channel },
  });
  if (info.errors || !info.data?.user) {
    throw new TwitchError(404, 'Twitch channel not found. Check the channel name and try again.', true);
  }
  const user = info.data.user;
  if (!user.stream) {
    throw new TwitchError(
      422,
      'This Twitch channel is offline. Start the stream on Twitch, then try again.',
      true,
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
    throw new TwitchError(504, 'Could not read the Twitch stream playlist. Check the connection and try again.');
  }
  if (!playlistOk) {
    throw new TwitchError(422, 'Twitch did not return a live stream for this channel. Try again in a moment.');
  }

  return {
    channel,
    displayName: user.displayName || channel,
    streamTitle: user.stream.title?.trim() || undefined,
    url,
    expiresAt: tokenExpiresAt(token),
  };
}
