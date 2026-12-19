'use client';

import {
  LIVE_AUTO_FALLBACK_SECONDS,
  LIVE_AUTO_MAX_CLIPS,
  LIVE_BUFFER_KEEP_SECONDS,
  LIVE_MAX_CAPTURE_SECONDS,
  LIVE_MIN_CAPTURE_SECONDS,
  normalizeLiveWindow,
} from '@/lib/live';
import type {
  AnalysisResult,
  LiveClipInfo,
  LiveSessionInfo,
  LiveSessionStatus,
} from '@/lib/types';
import { analyzeHostedClip, transmuxTsToMp4 } from '@/lib/client/browser-media';

export interface HostedClipResult {
  uploadId: string;
  title: string;
  duration: number;
  videoUrl: string;
  analysis: AnalysisResult;
}

interface BufferedSegment {
  url: string;
  duration: number;
  data?: Uint8Array;
  fetching?: Promise<void> | null;
  queued?: boolean;
  failedAt?: number;
}

interface PlaylistEntry {
  url: string;
  duration: number;
}

interface Variant {
  url: string;
  bandwidth: number;
  height: number;
}

interface HostedCallbacks {
  onUpdate: (info: LiveSessionInfo) => void;
  onAutoClip: (result: HostedClipResult) => void;
  onAutoClipEvicted: (uploadId: string) => void;
}

const MAX_PARALLEL_FETCHES = 4;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function timestampTitle(prefix: string): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${prefix} ${hh}:${mm}:${ss}`;
}

async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === 'string' && payload.error) return payload.error;
  } catch {
    // Use the fallback when the body is not JSON.
  }
  return fallback;
}

function parseMasterPlaylist(text: string): Variant[] {
  const lines = text.split(/\r?\n/);
  const variants: Variant[] = [];
  let pending: { bandwidth: number; height: number } | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
      const bandwidth = Number(/BANDWIDTH=(\d+)/i.exec(trimmed)?.[1] ?? 0);
      const height = Number(/RESOLUTION=\d+x(\d+)/i.exec(trimmed)?.[1] ?? 0);
      pending = { bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0, height: Number.isFinite(height) ? height : 0 };
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (pending) {
      variants.push({ url: trimmed, bandwidth: pending.bandwidth, height: pending.height });
      pending = null;
    }
  }
  return variants;
}

function pickVariant(variants: Variant[]): Variant | null {
  if (variants.length === 0) return null;
  const withHeight = variants.filter((variant) => variant.height > 0);
  if (withHeight.length > 0) {
    return [...withHeight].sort((a, b) => {
      const da = Math.abs(a.height - 720);
      const db = Math.abs(b.height - 720);
      if (da !== db) return da - db;
      return a.bandwidth - b.bandwidth;
    })[0];
  }
  return [...variants].sort((a, b) => a.bandwidth - b.bandwidth)[0];
}

function parseMediaPlaylist(text: string): { entries: PlaylistEntry[]; ended: boolean } {
  const lines = text.split(/\r?\n/);
  const entries: PlaylistEntry[] = [];
  let duration: number | null = null;
  let ended = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#EXTINF:')) {
      const value = Number(trimmed.slice('#EXTINF:'.length).split(',')[0]);
      duration = Number.isFinite(value) && value > 0 ? value : null;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-ENDLIST')) {
      ended = true;
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    entries.push({ url: trimmed, duration: duration ?? 2 });
    duration = null;
  }
  return { entries, ended };
}

/**
 * Relay links get a new signature on every playlist poll, so segment identity
 * comes from the upstream path. The same media segment keeps the same key.
 */
function stableSegmentKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'http://clutch.local');
    if (parsed.pathname === '/api/live/hls' && parsed.searchParams.has('url')) {
      const upstream = new URL(parsed.searchParams.get('url') ?? '');
      return `relay:${upstream.origin}${upstream.pathname}`;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split(/[?#]/)[0] ?? rawUrl;
  }
}

/**
 * A live session that runs in the browser for the hosted preview. It reads
 * HLS playlists and segments through the Worker proxy, keeps a rolling buffer,
 * remuxes clips with mux.js, and analyzes them with browser audio APIs.
 */
export class HostedLiveSession {
  readonly id: string;
  readonly source: 'url' | 'twitch';
  title: string;
  twitchChannel?: string;
  streamTitle?: string;

  private playbackUrl: string;
  private activePlaylistUrl: string | null = null;
  private expiresAt?: number;
  private lastRefreshAt = 0;
  private status: LiveSessionStatus = 'connecting';
  private error?: string;
  private reconnecting = false;
  private autoClip: boolean;
  private autoCutting = false;
  private windowSeconds: number;
  private autoClips: LiveClipInfo[] = [];
  private everLive = false;
  private failures = 0;
  private stopped = false;
  private started = false;
  private busy = false;
  private lastCaptureAt = 0;
  private pollTimer: number | null = null;
  private emitTimer: number | null = null;
  private segments: BufferedSegment[] = [];
  private segmentMap = new Map<string, BufferedSegment>();
  private fetchQueue: BufferedSegment[] = [];
  private activeFetches = 0;
  private callbacks: HostedCallbacks;

  constructor(info: LiveSessionInfo, callbacks: HostedCallbacks) {
    if (!info.playbackUrl) throw new Error('The live stream did not return a playback URL.');
    this.id = info.id;
    this.source = info.source === 'twitch' ? 'twitch' : 'url';
    this.title = info.title;
    this.twitchChannel = info.twitchChannel;
    this.streamTitle = info.streamTitle;
    this.playbackUrl = info.playbackUrl;
    this.expiresAt = info.expiresAt;
    this.autoClip = Boolean(info.autoClip);
    this.windowSeconds = normalizeLiveWindow(info.windowSeconds);
    this.callbacks = callbacks;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.emitTimer !== null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.fetchQueue = [];
  }

  setAutoClip(enabled: boolean): void {
    if (this.autoClip === enabled) return;
    this.autoClip = enabled;
    if (enabled) {
      this.lastCaptureAt = 0;
      this.scheduleRecent();
    }
    this.emit();
  }

  setWindow(seconds: number): void {
    this.windowSeconds = normalizeLiveWindow(seconds);
    this.scheduleRecent();
    this.emit();
  }

  info(): LiveSessionInfo {
    const buffered = this.bufferedSeconds();
    const rounded = Number(buffered.toFixed(1));
    return {
      id: this.id,
      title: this.title,
      status: this.status,
      bufferedSeconds: rounded,
      ready: this.status !== 'error' && rounded >= LIVE_MIN_CAPTURE_SECONDS,
      error: this.error,
      source: this.source,
      twitchChannel: this.twitchChannel,
      streamTitle: this.streamTitle,
      reconnecting: this.reconnecting,
      autoClip: this.autoClip,
      autoCutting: this.autoCutting,
      windowSeconds: this.windowSeconds,
      autoClips: this.autoClips.map((clip) => ({ ...clip })),
    };
  }

  private emit(): void {
    this.callbacks.onUpdate(this.info());
  }

  private emitSoon(): void {
    if (this.stopped || this.emitTimer !== null) return;
    this.emitTimer = window.setTimeout(() => {
      this.emitTimer = null;
      this.emit();
    }, 150);
  }

  private bufferedSeconds(): number {
    let i = this.segments.length - 1;
    while (i >= 0 && !this.segments[i].data) i--;
    let total = 0;
    for (; i >= 0; i--) {
      const segment = this.segments[i];
      if (!segment.data) break;
      total += segment.duration;
    }
    return total;
  }

  private mergeEntries(entries: PlaylistEntry[]): void {
    // Add only the newest part of very long playlists, up to the rolling buffer limit.
    let startIndex = entries.length;
    let sum = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const duration = entries[i].duration;
      if (sum > 0 && sum + duration > LIVE_BUFFER_KEEP_SECONDS) break;
      sum += duration;
      startIndex = i;
    }
    for (let i = startIndex; i < entries.length; i++) {
      const entry = entries[i];
      if (this.segmentMap.has(entry.url)) continue;
      const segment: BufferedSegment = { url: entry.url, duration: entry.duration };
      this.segments.push(segment);
      this.segmentMap.set(entry.url, segment);
    }
    this.scheduleRecent();
    this.evictOldSegments();
  }

  /** Fetches the newest segments needed for the current capture window. */
  private scheduleRecent(): void {
    const limit = Math.min(
      LIVE_BUFFER_KEEP_SECONDS,
      Math.max(LIVE_MIN_CAPTURE_SECONDS + 4, this.windowSeconds + 5),
    );
    let sum = 0;
    for (let i = this.segments.length - 1; i >= 0; i--) {
      const segment = this.segments[i];
      sum += segment.duration;
      if (sum > limit) break;
      if (!segment.data) this.scheduleFetch(segment);
    }
  }

  private evictOldSegments(): void {
    let total = 0;
    let cut = 0;
    for (let i = this.segments.length - 1; i >= 0; i--) {
      total += this.segments[i].duration;
      if (total > LIVE_BUFFER_KEEP_SECONDS) {
        cut = i;
        break;
      }
    }
    if (cut > 0) {
      for (let i = 0; i < cut; i++) this.segmentMap.delete(this.segments[i].url);
      this.segments = this.segments.slice(cut);
    }
  }

  private scheduleFetch(segment: BufferedSegment): void {
    if (this.stopped || segment.data || segment.fetching || segment.queued) return;
    if (segment.failedAt && Date.now() - segment.failedAt < 3000) return;
    segment.queued = true;
    this.fetchQueue.push(segment);
    this.drainFetchQueue();
  }

  private drainFetchQueue(): void {
    while (this.activeFetches < MAX_PARALLEL_FETCHES && this.fetchQueue.length > 0 && !this.stopped) {
      const segment = this.fetchQueue.shift();
      if (!segment) break;
      segment.queued = false;
      if (segment.data || segment.fetching) continue;
      this.activeFetches++;
      const run = (async () => {
        try {
          const response = await fetch(segment.url, {
            cache: 'no-store',
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new Error(`Segment returned ${response.status}`);
          const buffer = new Uint8Array(await response.arrayBuffer());
          if (buffer.byteLength < 188) throw new Error('Segment is empty');
          segment.data = buffer;
          segment.failedAt = undefined;
        } catch {
          segment.failedAt = Date.now();
        } finally {
          segment.fetching = null;
          this.activeFetches--;
          this.drainFetchQueue();
          this.emitSoon();
        }
      })();
      segment.fetching = run;
    }
  }

  private async waitForSegment(segment: BufferedSegment, timeoutMs = 12000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopped) {
      if (segment.data) return true;
      if (segment.fetching) {
        await segment.fetching;
        if (segment.data) return true;
      } else {
        // Retry a failed or unscheduled segment right away.
        segment.failedAt = undefined;
        this.scheduleFetch(segment);
        await delay(150);
      }
    }
    return Boolean(segment.data);
  }

  private async refreshTwitch(): Promise<void> {
    if (!this.twitchChannel) throw new Error('This Twitch channel is not set.');
    const response = await fetch('/api/live/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ twitch: this.twitchChannel }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(await responseError(response, 'Could not reconnect to Twitch.'));
    }
    const data = (await response.json()) as {
      playbackUrl?: string;
      displayName?: string;
      streamTitle?: string;
      expiresAt?: number;
    };
    if (!data.playbackUrl) throw new Error('Twitch did not return a playback URL.');
    this.playbackUrl = data.playbackUrl;
    this.expiresAt = data.expiresAt;
    if (data.displayName) this.title = `Twitch · ${data.displayName}`;
    if (data.streamTitle) this.streamTitle = data.streamTitle;
    this.activePlaylistUrl = null;
  }

  private async resolvePlaylist(): Promise<void> {
    if (this.source === 'twitch' && this.expiresAt && Date.now() > this.expiresAt - 60_000) {
      await this.refreshTwitch();
    }
    let playlistUrl = `/api/live/hls?url=${encodeURIComponent(this.playbackUrl)}`;
    let response = await fetch(playlistUrl, {
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(await responseError(response, 'Could not open this live stream.'));
    }
    let text = await response.text();
    if (!text.trimStart().startsWith('#EXTM3U')) {
      throw new Error('This link is not an HLS playlist. Hosted preview can clip Twitch channels and HLS (.m3u8) links.');
    }
    if (text.includes('#EXT-X-STREAM-INF:')) {
      const variant = pickVariant(parseMasterPlaylist(text));
      if (!variant) throw new Error('This live stream has no playable video.');
      playlistUrl = variant.url;
      response = await fetch(playlistUrl, {
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new Error(await responseError(response, 'Could not open this live stream.'));
      }
      text = await response.text();
      if (!text.trimStart().startsWith('#EXTM3U')) {
        throw new Error('The live stream playlist is not valid.');
      }
    }
    this.activePlaylistUrl = playlistUrl;
  }

  private async pollOnce(): Promise<void> {
    if (!this.activePlaylistUrl) await this.resolvePlaylist();
    if (!this.activePlaylistUrl) throw new Error('Could not open this live stream.');
    const response = await fetch(this.activePlaylistUrl, {
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(await responseError(response, 'Could not read the live stream.'));
    }
    const text = await response.text();
    if (!text.trimStart().startsWith('#EXTM3U')) {
      throw new Error('The live stream playlist is not valid.');
    }
    const { entries, ended } = parseMediaPlaylist(text);
    if (entries.length === 0) throw new Error('The live stream has no video segments yet.');
    this.mergeEntries(entries);
    this.failures = 0;
    this.reconnecting = false;
    this.error = undefined;
    if (!this.everLive) {
      this.everLive = true;
      this.status = 'live';
    }
    if (ended) {
      this.status = 'ended';
    }
  }

  private async loop(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.pollOnce();
    } catch (error) {
      this.failures++;
      const message = error instanceof Error && error.message ? error.message : 'Could not read the live stream.';
      if (this.source === 'twitch' && this.failures <= 10) {
        this.reconnecting = true;
        if (!this.everLive) this.status = 'connecting';
        if (Date.now() - this.lastRefreshAt > 5000) {
          this.lastRefreshAt = Date.now();
          try {
            await this.refreshTwitch();
          } catch (refreshError) {
            const refreshMessage =
              refreshError instanceof Error && refreshError.message
                ? refreshError.message
                : 'Could not reconnect to Twitch.';
            if (!this.everLive && (this.failures >= 3 || /offline|not found|not allow/i.test(refreshMessage))) {
              this.status = 'error';
              this.error = refreshMessage;
              this.reconnecting = false;
            }
          }
        }
        if (this.everLive && this.failures >= 10) {
          this.status = 'ended';
          this.reconnecting = false;
        }
      } else if (this.failures >= 3) {
        if (!this.everLive) {
          this.status = 'error';
          this.error = message;
        } else {
          this.status = 'ended';
          this.error = undefined;
        }
      }
    }
    this.emit();
    if (this.stopped) return;
    if (this.status === 'error' || this.status === 'ended') return;
    void this.maybeAutoCut();
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = null;
      void this.loop();
    }, 1000);
  }

  private pickSegments(seconds: number): BufferedSegment[] {
    const chosen: BufferedSegment[] = [];
    let total = 0;
    for (let i = this.segments.length - 1; i >= 0 && total < seconds; i--) {
      const segment = this.segments[i];
      chosen.push(segment);
      total += segment.duration;
    }
    chosen.reverse();
    return chosen;
  }

  private async cut(seconds: number, titlePrefix: string): Promise<HostedClipResult> {
    if (this.stopped) throw new Error('This live session has ended. Start the live stream again.');
    if (this.status === 'error') {
      throw new Error(this.error || 'This live stream is not available any more.');
    }
    const target = Math.min(
      LIVE_MAX_CAPTURE_SECONDS,
      Math.max(LIVE_MIN_CAPTURE_SECONDS, Math.round(seconds)),
    );
    if (this.bufferedSeconds() < LIVE_MIN_CAPTURE_SECONDS) {
      throw new Error(
        `Still buffering. Wait until ${LIVE_MIN_CAPTURE_SECONDS} seconds of the stream are ready.`,
      );
    }
    this.busy = true;
    try {
      let chosen: BufferedSegment[] = [];
      let waited = 0;
      while (waited < 15000 && !this.stopped) {
        chosen = this.pickSegments(target);
        const missing = chosen.filter((segment) => !segment.data);
        if (missing.length === 0) break;
        const results = await Promise.all(missing.map((segment) => this.waitForSegment(segment, 4000)));
        if (results.every(Boolean)) break;
        waited += 1000;
        await delay(500);
      }
      if (chosen.length === 0 || chosen.some((segment) => !segment.data)) {
        throw new Error('Still buffering. Wait a moment and try again.');
      }
      const total = chosen.reduce((sum, segment) => sum + segment.duration, 0);
      if (total < LIVE_MIN_CAPTURE_SECONDS) {
        throw new Error('Still buffering. Wait a moment and try again.');
      }
      const blob = await transmuxTsToMp4(chosen.map((segment) => segment.data as Uint8Array));
      const analysis = await analyzeHostedClip(blob, total);
      const uploadId = crypto.randomUUID();
      const title = timestampTitle(titlePrefix);
      const videoUrl = URL.createObjectURL(blob);
      return {
        uploadId,
        title,
        duration: analysis.duration,
        videoUrl,
        analysis,
      };
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  async capture(seconds: number): Promise<HostedClipResult> {
    let waited = 0;
    while ((this.busy || this.autoCutting) && waited < 30000) {
      await delay(250);
      waited += 250;
    }
    if (this.busy || this.autoCutting) {
      throw new Error('A clip is already being cut. Try again in a moment.');
    }
    return this.cut(seconds, 'Live clip');
  }

  private async maybeAutoCut(): Promise<void> {
    if (!this.autoClip || this.stopped || this.busy || this.autoCutting || this.status !== 'live') {
      return;
    }
    const buffered = this.bufferedSeconds();
    if (buffered < this.windowSeconds + 1) return;
    const now = Date.now();
    const first = this.lastCaptureAt === 0;
    const fallbackSeconds = Math.max(LIVE_AUTO_FALLBACK_SECONDS, this.windowSeconds);
    if (!first && now - this.lastCaptureAt < fallbackSeconds * 1000) return;
    this.autoCutting = true;
    this.emit();
    try {
      const result = await this.cut(this.windowSeconds, 'Auto clip');
      this.lastCaptureAt = Date.now();
      this.autoClips.push({
        uploadId: result.uploadId,
        title: result.title,
        duration: result.duration,
        videoUrl: result.videoUrl,
        createdAt: Date.now(),
      });
      if (this.autoClips.length > LIVE_AUTO_MAX_CLIPS) {
        const evicted = this.autoClips.splice(0, this.autoClips.length - LIVE_AUTO_MAX_CLIPS);
        for (const clip of evicted) this.callbacks.onAutoClipEvicted(clip.uploadId);
      }
      this.callbacks.onAutoClip(result);
    } catch (error) {
      if (!(error instanceof Error && /Still buffering/i.test(error.message))) {
        this.lastCaptureAt = Date.now();
        console.error(
          '[hosted-live] auto capture failed:',
          error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
        );
      }
    } finally {
      this.autoCutting = false;
      this.emit();
    }
  }
}
