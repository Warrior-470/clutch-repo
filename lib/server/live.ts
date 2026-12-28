import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkLiveUrl,
  checkTwitchChannel,
  LIVE_AUTO_COOLDOWN_SECONDS,
  LIVE_AUTO_FALLBACK_SECONDS,
  LIVE_AUTO_MAX_CLIPS,
  LIVE_AUTO_SPIKE_DB,
  LIVE_BUFFER_ENABLED,
  LIVE_BUFFER_KEEP_SECONDS,
  LIVE_MAX_CAPTURE_SECONDS,
  LIVE_MAX_SESSIONS,
  LIVE_MIN_CAPTURE_SECONDS,
  LIVE_START_TIMEOUT_MS,
  normalizeLiveWindow,
} from '@/lib/live';
import type {
  LiveCaptureResponse,
  LiveClipInfo,
  LiveSessionInfo,
  LiveSessionStatus,
} from '@/lib/types';
import { getLiveFfmpegPath, probeMedia, runCommand, UPLOADS_DIR } from './media';
import { deleteUpload, pruneUploads } from './uploads';
import { resolveTwitchPlayback, TwitchError } from './twitch';
import { getTwitchProxyUrl } from './twitchProxy';

const LIVE_ROOT = path.join(process.cwd(), '.data', 'live');
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const START_POLL_MS = 300;
const CAPTURE_TIMEOUT_MS = 170_000;
const STALE_DIR_MAX_AGE_MS = 60 * 60 * 1000;
const AUTO_TICK_MS = 3000;
const AUTO_SAMPLE_TIMEOUT_MS = 6000;
const WATCHDOG_MS = 5000;
const TWITCH_REFRESH_LEAD_MS = 2 * 60 * 1000;
const TWITCH_REFRESH_MIN_DELAY_MS = 20_000;
const TWITCH_DEFAULT_TOKEN_MS = 10 * 60 * 1000;
const TWITCH_STALL_MS = 25_000;
const TWITCH_DROP_BACKOFF_MS = [2_000, 4_000, 6_000, 8_000, 10_000, 15_000];
const TWITCH_LOOKUP_MAX_RETRIES = 5;

interface LiveAutoState {
  enabled: boolean;
  windowSeconds: number;
  baseline: number | null;
  lastSampleAt: number;
  lastCaptureAt: number;
  sampling: boolean;
  cutting: boolean;
  clips: LiveClipInfo[];
}

interface LiveRun {
  dir: string;
  listPath: string;
}

interface LiveSession {
  id: string;
  title: string;
  url: string;
  source: 'url' | 'twitch';
  twitchChannel?: string;
  streamTitle?: string;
  dir: string;
  /** One folder per FFmpeg run, so the buffer survives a reconnect. */
  runs: LiveRun[];
  child: ChildProcess;
  status: LiveSessionStatus;
  error?: string;
  lastSeenAt: number;
  everLive: boolean;
  stopping: boolean;
  busy: boolean;
  /** Changes on every relaunch so close events from an old reader are ignored. */
  generation: number;
  reconnecting: boolean;
  refreshing: boolean;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  twitchExpiresAt: number | null;
  /** Time of the last FFmpeg start, so the stall watchdog gives it time to fill segments. */
  lastLaunchAt: number;
  auto: LiveAutoState;
}

interface LiveSegment {
  file: string;
  duration: number;
  start: number;
  end: number;
}

interface LiveStore {
  sessions: Map<string, LiveSession>;
  pendingStarts: number;
  timer: ReturnType<typeof setInterval> | null;
  autoTimer: ReturnType<typeof setInterval> | null;
  watchdogTimer: ReturnType<typeof setInterval> | null;
  exitHandler: boolean;
}

const GLOBAL_KEY = '__clutchLiveStore';

export class LiveError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'LiveError';
    this.status = status;
  }
}

function store(): LiveStore {
  const host = globalThis as unknown as Record<string, LiveStore | boolean | undefined>;
  let current = host[GLOBAL_KEY] as LiveStore | undefined;
  if (!current) {
    current = {
      sessions: new Map(),
      pendingStarts: 0,
      timer: null,
      autoTimer: null,
      watchdogTimer: null,
      exitHandler: false,
    };
    host[GLOBAL_KEY] = current;
  }
  if (!current.timer) {
    current.timer = setInterval(() => {
      void sweepIdleSessions();
    }, 60_000);
    current.timer.unref?.();
  }
  if (!current.autoTimer) {
    current.autoTimer = setInterval(() => {
      void tickAutoClips();
    }, AUTO_TICK_MS);
    current.autoTimer.unref?.();
  }
  if (!current.watchdogTimer) {
    current.watchdogTimer = setInterval(() => {
      void tickTwitchWatchdog();
    }, WATCHDOG_MS);
    current.watchdogTimer.unref?.();
  }
  if (!current.exitHandler) {
    current.exitHandler = true;
    process.once('exit', () => {
      for (const session of current?.sessions.values() ?? []) {
        try {
          session.child.kill('SIGKILL');
        } catch {
          // The process is already gone.
        }
      }
    });
  }
  return current;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeSegmentName(name: string): string | null {
  const base = name.trim();
  if (!base || base !== path.basename(base) || !/^[\w.-]+\.ts$/i.test(base)) return null;
  return base;
}

function readSegments(session: LiveSession): LiveSegment[] {
  const segments: LiveSegment[] = [];
  for (const run of session.runs) {
    const raw = readFileSyncSafe(run.listPath);
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const parts = line.trim().split(',');
      if (parts.length !== 3) continue;
      const name = safeSegmentName(parts[0]);
      const start = Number(parts[1]);
      const end = Number(parts[2]);
      if (!name || !Number.isFinite(start) || !Number.isFinite(end)) continue;
      const duration = end - start;
      if (duration <= 0.05) continue;
      const fullPath = path.join(run.dir, name);
      if (!existsSync(fullPath)) continue;
      segments.push({ file: fullPath, duration, start, end });
    }
  }
  return segments;
}

// CSV reads are tiny and happen on every status poll; a sync read keeps the
// status calculation deterministic while files are being written by FFmpeg.
function readFileSyncSafe(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Returns the mtime of the newest segment file, falling back to older runs if
 * the active reader has not listed a file yet. Twitch ad segments have tiny
 * CSV durations, so readSegments skips them; the watchdog must still count
 * their files as reader progress.
 */
function newestSegmentMtime(session: LiveSession): number | null {
  for (let runIndex = session.runs.length - 1; runIndex >= 0; runIndex--) {
    const run = session.runs[runIndex];
    const raw = readFileSyncSafe(run.listPath);
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const parts = lines[i].trim().split(',');
      if (parts.length !== 3) continue;
      const name = safeSegmentName(parts[0]);
      if (!name) continue;
      try {
        return statSync(path.join(run.dir, name)).mtimeMs;
      } catch {
        // The file may be removed by pruning while the list is read.
      }
    }
  }
  return null;
}

async function pruneSegments(session: LiveSession, segments: LiveSegment[]): Promise<LiveSegment[]> {
  if (segments.length === 0) return segments;
  const kept: LiveSegment[] = [];
  let total = 0;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    if (total >= LIVE_BUFFER_KEEP_SECONDS) break;
    kept.push(segment);
    total += segment.duration;
  }
  kept.reverse();
  const keptPaths = new Set(kept.map((segment) => segment.file));
  const old = segments.filter((segment) => !keptPaths.has(segment.file));
  await Promise.all(old.map((segment) => unlink(segment.file).catch(() => {})));
  return kept;
}

function markLiveIfReady(session: LiveSession, segments: LiveSegment[]): void {
  // The newest segment must come from the current reader. Old buffered segments
  // keep working for captures, but they do not make a reconnecting reader live.
  if (session.reconnecting || session.reconnectTimer) return;
  if (session.status !== 'connecting' && session.status !== 'live') return;
  const newest = segments[segments.length - 1];
  const currentRun = session.runs[session.runs.length - 1];
  if (!newest || !currentRun || !newest.file.startsWith(currentRun.dir + path.sep)) return;
  session.status = 'live';
  session.everLive = true;
  session.error = undefined;
}

async function buildInfo(session: LiveSession): Promise<LiveSessionInfo> {
  const allSegments = readSegments(session);
  markLiveIfReady(session, allSegments);
  const segments = await pruneSegments(session, allSegments);
  const buffered = segments.reduce((sum, segment) => sum + segment.duration, 0);
  const rounded = Number(buffered.toFixed(1));
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    bufferedSeconds: rounded,
    ready:
      session.status !== 'error' &&
      rounded >= LIVE_MIN_CAPTURE_SECONDS &&
      segments.length > 0,
    error: session.error,
    source: session.source,
    twitchChannel: session.twitchChannel,
    streamTitle: session.streamTitle,
    reconnecting: session.reconnecting || Boolean(session.reconnectTimer),
    autoClip: session.auto.enabled,
    autoCutting: session.auto.cutting,
    windowSeconds: session.auto.windowSeconds,
    autoClips: session.auto.clips.map((clip) => ({ ...clip })),
  };
}

async function launchIngest(session: LiveSession): Promise<boolean> {
  const generation = ++session.generation;
  const runDir = path.join(session.dir, `run-${session.runs.length}`);
  const listPath = path.join(runDir, 'segments.csv');
  try {
    await mkdir(runDir, { recursive: true });
    await writeFile(listPath, '', 'utf8');
  } catch {
    session.error = 'Could not prepare the live stream buffer.';
    return false;
  }
  if (session.stopping || generation !== session.generation) return false;
  session.runs.push({ dir: runDir, listPath });

  const parsed = new URL(session.url);
  const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  const inputOptions = isHttp
    ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2']
    : [];
  const outputPattern = path.join(runDir, 'seg-%06d.ts');
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    ...inputOptions,
    '-i',
    session.url,
    '-map',
    '0:v:0?',
    '-map',
    '0:a:0?',
    '-c',
    'copy',
    '-f',
    'segment',
    '-segment_time',
    '1',
    '-segment_format',
    'mpegts',
    '-reset_timestamps',
    '1',
    '-segment_list',
    listPath,
    '-segment_list_type',
    'csv',
    outputPattern,
  ];

  let child: ChildProcess;
  try {
    child = spawn(getLiveFfmpegPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch {
    session.error = 'FFmpeg is not available on this server.';
    return false;
  }
  session.child = child;
  session.lastLaunchAt = Date.now();
  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });
  child.on('error', () => {
    if (session.stopping || generation !== session.generation) return;
    if (session.source === 'twitch' && session.everLive) {
      handleTwitchDrop(session);
      return;
    }
    session.status = 'error';
    session.error = 'Could not start the live stream reader.';
  });
  child.on('close', () => {
    if (session.stopping || generation !== session.generation) return;
    if (session.source === 'twitch' && session.everLive) {
      // A dropped Twitch reader is not the end of the session. Refresh the
      // playback token and start a new reader while the old buffer stays usable.
      handleTwitchDrop(session);
      return;
    }
    if (session.source === 'twitch') {
      if (session.status === 'error') return;
      session.status = 'error';
      session.error = 'Could not open this Twitch stream. Make sure the channel is live.';
      const line = stderrTail.trim().split('\n').filter(Boolean).pop();
      if (line && /ffmpeg|invalid|not found|error/i.test(line) && !/https?:\/\//i.test(line)) {
        console.error('[live] stream reader stopped:', line.slice(0, 240));
      }
      return;
    }
    if (session.status === 'error') return;
    if (session.everLive) {
      session.status = 'ended';
      session.error = undefined;
    } else {
      session.status = 'error';
      session.error = 'Could not open this live stream. Check the URL and make sure it is live.';
      // Keep the tail in memory only; never log stream URLs or stream keys.
      const line = stderrTail.trim().split('\n').filter(Boolean).pop();
      if (line && /ffmpeg|invalid|not found|error/i.test(line) && !/https?:\/\//i.test(line)) {
        console.error('[live] stream reader stopped:', line.slice(0, 240));
      }
    }
  });
  return true;
}

/* ------------------------------------------------------------------ */
/* Twitch token refresh and reconnect                                  */
/* ------------------------------------------------------------------ */

function clearTwitchTimers(session: LiveSession): void {
  if (session.refreshTimer) clearTimeout(session.refreshTimer);
  if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
  session.refreshTimer = null;
  session.reconnectTimer = null;
}

function scheduleTwitchRefresh(session: LiveSession): void {
  if (session.refreshTimer) {
    clearTimeout(session.refreshTimer);
    session.refreshTimer = null;
  }
  if (session.source !== 'twitch' || session.stopping) return;
  const expiresAt = session.twitchExpiresAt ?? Date.now() + TWITCH_DEFAULT_TOKEN_MS;
  const delayMs = Math.max(
    TWITCH_REFRESH_MIN_DELAY_MS,
    expiresAt - Date.now() - TWITCH_REFRESH_LEAD_MS,
  );
  session.refreshTimer = setTimeout(() => {
    session.refreshTimer = null;
    if (session.stopping || session.reconnecting || session.refreshing) return;
    if (session.status !== 'live') return;
    void refreshTwitchSession(session, 'refresh');
  }, delayMs);
  session.refreshTimer.unref?.();
}

function scheduleTwitchReconnect(session: LiveSession): void {
  if (session.stopping || session.reconnectTimer) return;
  session.reconnecting = true;
  if (session.everLive && session.status !== 'error') session.status = 'connecting';
  const waitMs =
    TWITCH_DROP_BACKOFF_MS[Math.min(session.reconnectAttempts, TWITCH_DROP_BACKOFF_MS.length - 1)];
  session.reconnectAttempts += 1;
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    if (session.stopping) return;
    void refreshTwitchSession(session, 'drop');
  }, waitMs);
  session.reconnectTimer.unref?.();
}

function handleTwitchDrop(session: LiveSession): void {
  if (session.stopping || session.source !== 'twitch') return;
  if (session.refreshing || session.reconnectTimer) return;
  session.reconnecting = true;
  if (session.everLive) session.status = 'connecting';
  session.error = undefined;
  void refreshTwitchSession(session, 'drop');
}

/**
 * Gets a fresh Twitch token, swaps the reader to the new playlist and keeps the
 * old segments. For a drop it retries with backoff. If Twitch says the channel
 * is offline, the session ends cleanly.
 */
async function refreshTwitchSession(
  session: LiveSession,
  reason: 'refresh' | 'drop',
): Promise<void> {
  if (session.stopping || session.refreshing || !session.twitchChannel) return;
  session.refreshing = true;
  try {
    if (reason === 'drop') {
      session.reconnecting = true;
      if (session.everLive) session.status = 'connecting';
    }

    // Ignore events from the old reader, then stop it.
    session.generation += 1;
    try {
      session.child.kill('SIGKILL');
    } catch {
      // The old reader may already be gone.
    }

    let resolved;
    try {
      resolved = await resolveTwitchPlayback(session.twitchChannel);
    } catch (error) {
      if (session.stopping) return;
      if (error instanceof TwitchError && error.final) {
        clearTwitchTimers(session);
        session.reconnecting = false;
        session.status = 'ended';
        session.error = undefined;
        return;
      }
      if (session.reconnectAttempts >= TWITCH_LOOKUP_MAX_RETRIES) {
        clearTwitchTimers(session);
        session.reconnecting = false;
        session.status = 'error';
        session.error =
          error instanceof TwitchError && error.message
            ? error.message
            : "Twitch playback lookup failed. Paste the stream's HLS link in the Stream URL tab instead.";
        return;
      }
      scheduleTwitchReconnect(session);
      return;
    }
    if (session.stopping) return;

    let proxyUrl: string;
    try {
      proxyUrl = await getTwitchProxyUrl(resolved.url);
    } catch {
      if (!session.stopping) scheduleTwitchReconnect(session);
      return;
    }
    if (session.stopping) return;

    session.url = proxyUrl;
    session.twitchExpiresAt = resolved.expiresAt ?? Date.now() + TWITCH_DEFAULT_TOKEN_MS;
    session.streamTitle = resolved.streamTitle ?? session.streamTitle;
    if (resolved.displayName) session.title = `Twitch · ${resolved.displayName}`;
    session.reconnectAttempts = 0;
    session.error = undefined;
    session.reconnecting = false;
    session.status = reason === 'refresh' ? 'live' : 'connecting';

    const started = await launchIngest(session);
    if (session.stopping) return;
    if (!started) {
      scheduleTwitchReconnect(session);
      return;
    }
    scheduleTwitchRefresh(session);
  } finally {
    session.refreshing = false;
  }
}

/** Restarts a Twitch reader whose segment list has stopped growing. */
async function tickTwitchWatchdog(): Promise<void> {
  const current = store();
  const now = Date.now();
  for (const session of [...current.sessions.values()]) {
    if (session.source !== 'twitch' || session.stopping || session.refreshing) continue;
    if (session.reconnecting || session.reconnectTimer) continue;
    if (session.status !== 'live') continue;
    if (now - session.lastLaunchAt < TWITCH_STALL_MS) continue;
    const newestMtime = newestSegmentMtime(session);
    if (newestMtime === null) continue;
    if (now - newestMtime > TWITCH_STALL_MS) {
      handleTwitchDrop(session);
    }
  }
}

async function removeStaleDirs(): Promise<void> {
  try {
    await mkdir(LIVE_ROOT, { recursive: true });
    const active = store().sessions;
    const activeDirs = new Set([...active.values()].map((session) => path.resolve(session.dir)));
    const entries = await readdir(LIVE_ROOT, { withFileTypes: true });
    const now = Date.now();
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isDirectory()) return;
        const full = path.resolve(LIVE_ROOT, entry.name);
        if (activeDirs.has(full)) return;
        try {
          const info = await stat(full);
          if (info.mtimeMs < now - STALE_DIR_MAX_AGE_MS) {
            await rm(full, { recursive: true, force: true });
          }
        } catch {
          // The folder may be removed by another request.
        }
      }),
    );
  } catch {
    // Cleanup is best effort.
  }
}

async function stopSession(session: LiveSession): Promise<void> {
  session.stopping = true;
  session.generation += 1;
  session.reconnecting = false;
  clearTwitchTimers(session);
  store().sessions.delete(session.id);
  const child = session.child;
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('close', done);
    setTimeout(done, 700);
  });
  try {
    child.kill('SIGKILL');
  } catch {
    // The reader may already have exited.
  }
  await exited;
  await rm(session.dir, { recursive: true, force: true }).catch(() => {});
}

async function sweepIdleSessions(): Promise<void> {
  const current = store();
  const now = Date.now();
  const stale = [...current.sessions.values()].filter(
    (session) => now - session.lastSeenAt > IDLE_TIMEOUT_MS,
  );
  await Promise.all(stale.map((session) => stopSession(session)));
}

export function getLiveSession(id: string): LiveSession | null {
  return store().sessions.get(id) ?? null;
}

export interface StartLiveInput {
  url?: unknown;
  twitch?: unknown;
  autoClip?: unknown;
  windowSeconds?: unknown;
}

export async function startLiveSession(input: StartLiveInput): Promise<LiveSessionInfo> {
  if (!LIVE_BUFFER_ENABLED) {
    throw new LiveError(409, 'The live buffer is off. Live capture runs in the browser without a server buffer.');
  }
  const wantsTwitch =
    input.twitch !== undefined && input.twitch !== null && String(input.twitch).trim() !== '';

  let target: { source: 'url' | 'twitch'; url?: string; title?: string; twitchChannel?: string };
  if (wantsTwitch) {
    const parsed = checkTwitchChannel(input.twitch);
    if (!parsed.ok) throw new LiveError(422, parsed.error);
    target = { source: 'twitch', twitchChannel: parsed.channel };
  } else {
    const checked = checkLiveUrl(input.url);
    if (!checked.ok) throw new LiveError(422, checked.error);
    target = { source: 'url', url: checked.url, title: checked.title };
  }

  await sweepIdleSessions();
  await removeStaleDirs();

  const current = store();
  if (current.sessions.size + current.pendingStarts >= LIVE_MAX_SESSIONS) {
    throw new LiveError(
      429,
      `${LIVE_MAX_SESSIONS} live streams are already open. Stop one before starting another.`,
    );
  }
  current.pendingStarts += 1;

  try {
    let url = target.url ?? '';
    let title = target.title ?? '';
    let streamTitle: string | undefined;
    let twitchExpiresAt: number | null = null;
    if (target.source === 'twitch' && target.twitchChannel) {
      let resolved;
      try {
        resolved = await resolveTwitchPlayback(target.twitchChannel);
      } catch (error) {
        if (error instanceof TwitchError) throw new LiveError(error.status, error.message);
        throw new LiveError(502, 'Could not reach Twitch. Check the connection and try again.');
      }
      try {
        url = await getTwitchProxyUrl(resolved.url);
      } catch {
        throw new LiveError(500, 'Could not start the Twitch stream reader. Try again.');
      }
      title = `Twitch · ${resolved.displayName || target.twitchChannel}`;
      streamTitle = resolved.streamTitle;
      twitchExpiresAt = resolved.expiresAt ?? Date.now() + TWITCH_DEFAULT_TOKEN_MS;
    }

    const id = randomUUID();
    const dir = path.join(LIVE_ROOT, id);
    await mkdir(dir, { recursive: true });

    const placeholder = {} as ChildProcess;
    const session: LiveSession = {
      id,
      title,
      url,
      source: target.source,
      twitchChannel: target.twitchChannel,
      streamTitle,
      dir,
      runs: [],
      child: placeholder,
      status: 'connecting',
      lastSeenAt: Date.now(),
      everLive: false,
      stopping: false,
      busy: false,
      generation: 0,
      reconnecting: false,
      refreshing: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      refreshTimer: null,
      twitchExpiresAt,
      lastLaunchAt: 0,
      auto: {
        enabled: input.autoClip === true,
        windowSeconds: normalizeLiveWindow(input.windowSeconds),
        baseline: null,
        lastSampleAt: 0,
        lastCaptureAt: 0,
        sampling: false,
        cutting: false,
        clips: [],
      },
    };
    current.sessions.set(id, session);
    const launched = await launchIngest(session);
    if (!launched && !session.stopping) {
      session.status = 'error';
      session.error = session.error || 'Could not start the live stream reader.';
    }

    const deadline = Date.now() + LIVE_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (session.status === 'error') {
        const message =
          session.error || 'Could not open this live stream. Check the URL and make sure it is live.';
        await stopSession(session);
        throw new LiveError(422, message);
      }
      const segments = readSegments(session);
      if (segments.length > 0) {
        markLiveIfReady(session, segments);
        scheduleTwitchRefresh(session);
        return buildInfo(session);
      }
      if (session.status === 'ended') break;
      await delay(START_POLL_MS);
    }

    await stopSession(session);
    throw new LiveError(
      504,
      'Could not connect to this live stream in time. Check that the URL is live and try again.',
    );
  } finally {
    current.pendingStarts -= 1;
  }
}

export async function getLiveSessionInfo(id: string): Promise<LiveSessionInfo | null> {
  const session = getLiveSession(id);
  if (!session) return null;
  const now = Date.now();
  session.lastSeenAt = now;
  return buildInfo(session);
}

/** Returns all open live sessions so a page or device can resume them. */
export async function getActiveLiveSessionsInfo(): Promise<LiveSessionInfo[]> {
  const sessions = [...store().sessions.values()];
  if (!LIVE_BUFFER_ENABLED) {
    await Promise.all(sessions.map((session) => stopSession(session)));
    return [];
  }
  const active: LiveSessionInfo[] = [];
  for (const session of sessions) {
    if (session.stopping) continue;
    session.lastSeenAt = Date.now();
    active.push(await buildInfo(session));
  }
  return active;
}

/** Returns the newest running Twitch session so a new page or device can resume it. */
export async function getActiveTwitchSessionInfo(): Promise<LiveSessionInfo | null> {
  const active = await getActiveLiveSessionsInfo();
  for (let i = active.length - 1; i >= 0; i--) {
    const session = active[i];
    if (session.source !== 'twitch') continue;
    if (session.status !== 'live' && session.status !== 'connecting') continue;
    return session;
  }
  return null;
}

export async function stopLiveSession(id: string): Promise<void> {
  const session = getLiveSession(id);
  if (!session) return;
  await stopSession(session);
}

function timestampTitle(prefix = 'Live clip'): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${prefix} ${hh}:${mm}:${ss}`;
}

function escapeConcatPath(filePath: string): string {
  return filePath.replace(/'/g, "'\\''");
}

export async function captureLiveClip(
  id: string,
  rawSeconds: unknown,
  options: { titlePrefix?: string } = {},
): Promise<LiveCaptureResponse> {
  const session = getLiveSession(id);
  if (!session) {
    throw new LiveError(404, 'This live session has ended. Start the live stream again.');
  }
  session.lastSeenAt = Date.now();
  if (session.stopping) {
    throw new LiveError(409, 'This live stream is stopping.');
  }
  if (session.busy) {
    throw new LiveError(409, 'A clip is already being cut. Try again in a moment.');
  }
  session.busy = true;

  try {
    const allSegments = readSegments(session);
    markLiveIfReady(session, allSegments);
    if (session.status === 'error') {
      throw new LiveError(409, session.error || 'This live stream is not available any more.');
    }
    const segments = await pruneSegments(session, allSegments);
    const available = segments.reduce((sum, segment) => sum + segment.duration, 0);
    if (available < LIVE_MIN_CAPTURE_SECONDS) {
      throw new LiveError(
        409,
        `Still buffering. Wait until ${LIVE_MIN_CAPTURE_SECONDS} seconds of the stream are ready.`,
      );
    }

    const requested = Number(rawSeconds);
    const target = Number.isFinite(requested)
      ? Math.min(LIVE_MAX_CAPTURE_SECONDS, Math.max(LIVE_MIN_CAPTURE_SECONDS, Math.round(requested)))
      : 30;

    const chosen: LiveSegment[] = [];
    let selectedDuration = 0;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (selectedDuration >= target) break;
      chosen.push(segments[i]);
      selectedDuration += segments[i].duration;
    }
    chosen.reverse();

    const clipDuration = Math.min(target, selectedDuration);
    const skip = Math.max(0, selectedDuration - clipDuration);
    if (clipDuration < LIVE_MIN_CAPTURE_SECONDS) {
      throw new LiveError(409, 'Still buffering. Wait a moment and try again.');
    }

    await mkdir(UPLOADS_DIR, { recursive: true });
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'clutch-live-'));
    const uploadId = randomUUID();
    const metaPath = path.join(UPLOADS_DIR, `${uploadId}.json`);
    const finalPath = path.join(UPLOADS_DIR, `${uploadId}.mp4`);
    let moved = false;

    try {
      const concatPath = path.join(workDir, 'segments.txt');
      const concatBody = chosen
        .map((segment) => `file '${escapeConcatPath(segment.file)}'`)
        .join('\n');
      await writeFile(concatPath, `${concatBody}\n`, 'utf8');
      const outPath = path.join(workDir, 'out.mp4');

      await runCommand(
        getLiveFfmpegPath(),
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          concatPath,
          '-ss',
          skip.toFixed(3),
          '-t',
          clipDuration.toFixed(3),
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-vf',
          'scale=1280:720:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '160k',
          '-ar',
          '48000',
          '-movflags',
          '+faststart',
          '-t',
          clipDuration.toFixed(3),
          outPath,
        ],
        { cwd: workDir, timeoutMs: CAPTURE_TIMEOUT_MS },
      );

      await copyFile(outPath, finalPath);
      moved = true;
      const info = await probeMedia(finalPath);
      await writeFile(metaPath, JSON.stringify({ ext: 'mp4' }), 'utf8');
      await pruneUploads().catch(() => {});

      const title = timestampTitle(options.titlePrefix);
      return {
        uploadId,
        title,
        duration: Number(info.duration.toFixed(3)),
        videoUrl: `/api/upload?id=${uploadId}`,
      };
    } catch (error) {
      if (moved) await unlink(finalPath).catch(() => {});
      await unlink(metaPath).catch(() => {});
      if (error instanceof LiveError) throw error;
      console.error(
        '[live] capture failed:',
        error instanceof Error ? error.message.slice(0, 300) : 'unknown error',
      );
      throw new LiveError(500, 'Could not cut this live moment. Try again.');
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    session.busy = false;
  }
}

/** Measures the mean volume of one buffered segment in dB, or null when it has no audio. */
function measureLoudness(file: string): Promise<number | null> {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    let child: ChildProcess;
    const done = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(
        getLiveFfmpegPath(),
        ['-hide_banner', '-nostdin', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // The probe may already have exited.
      }
      done(null);
    }, AUTO_SAMPLE_TIMEOUT_MS);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', () => done(null));
    child.on('close', () => {
      const match = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr);
      if (!match) {
        done(null);
        return;
      }
      const value = Number(match[1]);
      done(Number.isFinite(value) ? value : null);
    });
  });
}

/**
 * Runs while auto-clip is on. It samples the newest buffered second, then cuts
 * a clip when the sound jumps above its recent level, or after a short wait.
 */
async function tickAutoClip(session: LiveSession): Promise<void> {
  const auto = session.auto;
  if (!LIVE_BUFFER_ENABLED || !auto.enabled || auto.sampling || session.busy || session.stopping) return;
  if (session.status !== 'live') return;
  const now = Date.now();
  if (now - auto.lastSampleAt < AUTO_TICK_MS - 300) return;
  auto.sampling = true;
  try {
    const allSegments = readSegments(session);
    markLiveIfReady(session, allSegments);
    const segments = await pruneSegments(session, allSegments);
    if (!auto.enabled || session.busy || session.stopping) return;
    const buffered = segments.reduce((sum, segment) => sum + segment.duration, 0);
    if (segments.length === 0 || buffered < auto.windowSeconds + 1) return;
    const newest = segments[segments.length - 1];
    const value = await measureLoudness(newest.file);
    auto.lastSampleAt = Date.now();
    if (!auto.enabled || session.busy || session.stopping || session.status !== 'live') {
      return;
    }

    let spike = false;
    if (value !== null) {
      const previous = auto.baseline;
      spike = previous !== null && value > previous + LIVE_AUTO_SPIKE_DB && value > -40;
      auto.baseline = previous === null ? value : previous * 0.8 + value * 0.2;
    }

    const sinceLast = Date.now() - auto.lastCaptureAt;
    const firstCut = auto.lastCaptureAt === 0;
    const fallbackSeconds = Math.max(LIVE_AUTO_FALLBACK_SECONDS, auto.windowSeconds);
    const cooldownSeconds = Math.max(
      LIVE_AUTO_COOLDOWN_SECONDS,
      Math.round(auto.windowSeconds / 2),
    );
    const cooldownOk = firstCut || sinceLast >= cooldownSeconds * 1000;
    const fallbackDue = firstCut || sinceLast >= fallbackSeconds * 1000;
    if (!fallbackDue && !(spike && cooldownOk)) return;

    const previousLast = auto.lastCaptureAt;
    let clip: LiveCaptureResponse;
    auto.cutting = true;
    try {
      clip = await captureLiveClip(session.id, auto.windowSeconds, { titlePrefix: 'Auto clip' });
    } catch (error) {
      auto.lastCaptureAt = error instanceof LiveError && error.status === 409 ? previousLast : Date.now();
      if (!(error instanceof LiveError && error.status === 409)) {
        console.error(
          '[live] auto capture failed:',
          error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
        );
      }
      return;
    } finally {
      auto.cutting = false;
    }
    auto.lastCaptureAt = Date.now();
    if (store().sessions.get(session.id) !== session) {
      void deleteUpload(clip.uploadId);
      return;
    }
    auto.clips.push({
      uploadId: clip.uploadId,
      title: clip.title,
      duration: clip.duration,
      videoUrl: clip.videoUrl,
      createdAt: Date.now(),
    });
    if (auto.clips.length > LIVE_AUTO_MAX_CLIPS) {
      auto.clips.splice(0, auto.clips.length - LIVE_AUTO_MAX_CLIPS);
    }
  } catch (error) {
    console.error(
      '[live] auto-clip tick failed:',
      error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
    );
  } finally {
    auto.sampling = false;
  }
}

async function tickAutoClips(): Promise<void> {
  const current = store();
  await Promise.all([...current.sessions.values()].map((session) => tickAutoClip(session)));
}

/** Turns auto-clip on or off and updates the window it uses. */
export async function setLiveAuto(
  id: string,
  options: { enabled?: unknown; windowSeconds?: unknown },
): Promise<LiveSessionInfo> {
  const session = getLiveSession(id);
  if (!session) {
    throw new LiveError(404, 'This live session has ended. Start the live stream again.');
  }
  session.lastSeenAt = Date.now();
  if (!LIVE_BUFFER_ENABLED) {
    session.auto.enabled = false;
    if (options.windowSeconds !== undefined) {
      session.auto.windowSeconds = normalizeLiveWindow(options.windowSeconds);
    }
    return buildInfo(session);
  }
  if (typeof options.enabled === 'boolean') {
    const wasEnabled = session.auto.enabled;
    session.auto.enabled = options.enabled;
    if (options.enabled && !wasEnabled) {
      session.auto.baseline = null;
      session.auto.lastSampleAt = 0;
      session.auto.lastCaptureAt = 0;
    }
  }
  if (options.windowSeconds !== undefined) {
    session.auto.windowSeconds = normalizeLiveWindow(options.windowSeconds);
  }
  return buildInfo(session);
}
