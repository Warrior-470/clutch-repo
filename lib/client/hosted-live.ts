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
import { analyzeHostedClip, buildFmp4Clip, transmuxTsToMp4 } from '@/lib/client/browser-media';

export interface HostedClipResult {
  uploadId: string;
  title: string;
  duration: number;
  videoUrl: string;
  blob: Blob;
  createdAt: number;
  analysis: AnalysisResult;
}

interface InitSegment {
  url: string;
  key: string;
  data?: Uint8Array;
  fetching?: Promise<void> | null;
  failedAt?: number;
}

interface BufferedSegment {
  key: string;
  url: string;
  duration: number;
  init?: InitSegment | null;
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

interface RelayPullResult {
  playlistUrl: string;
  playlistText: string;
  files: Array<{ key: string; data: Uint8Array | null }>;
}

interface HostedCallbacks {
  onUpdate: (info: LiveSessionInfo) => void;
  onAutoClip: (result: HostedClipResult) => void;
  onAutoClipEvicted: (uploadId: string) => void;
}

const MAX_BATCH_SEGMENTS = 8;
const MAX_PULL_SEGMENTS = 12;
const MAX_PULL_RESPONSE_FILES = MAX_PULL_SEGMENTS + 1;
const MAX_PARALLEL_BATCHES = 2;
const PLAYLIST_POLL_MS = 10_000;
const RELAY_BACKOFF_MS = [20_000, 40_000, 60_000] as const;
const RELAY_STALL_POLLS = 2;
const MAX_PULL_HAVE_KEYS = 256;
const MAX_DIRECT_FETCHES = 4;
const MEDIA_CACHE_NAME = 'clutch-live-media-v1';
const MEDIA_CACHE_MAX_ENTRIES = 96;
const MEDIA_CACHE_PREFIX = '/__clutch-live-cache/';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function isTwitchMediaUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      /(^|\.)(ttvnw\.net|twitch\.tv|jtvnw\.net)$/i.test(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** Reads the upstream stream URL from a signed /api/live/hls link. */
function relayUpstreamUrl(url: string): string | null {
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://clutch.local';
    const parsed = new URL(url, base);
    if (parsed.pathname !== '/api/live/hls') return null;
    const raw = parsed.searchParams.get('url');
    if (!raw) return null;
    const upstream = new URL(raw);
    if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') return null;
    return upstream.toString();
  } catch {
    return null;
  }
}

function absoluteUrl(url: string): string | null {
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://clutch.local';
    return new URL(url, base).toString();
  } catch {
    return null;
  }
}

function mediaCacheRequest(key: string): Request | null {
  if (typeof caches === 'undefined' || typeof window === 'undefined') return null;
  try {
    const url = new URL(`${MEDIA_CACHE_PREFIX}${encodeURIComponent(key)}`, window.location.origin);
    return new Request(url.toString());
  } catch {
    return null;
  }
}

/** Repeat stream files stay in the browser cache, so a second visit costs no request. */
async function readCachedMedia(key: string): Promise<Uint8Array | null> {
  const request = mediaCacheRequest(key);
  if (!request) return null;
  try {
    const cache = await caches.open(MEDIA_CACHE_NAME);
    const response = await cache.match(request);
    if (!response) return null;
    const data = new Uint8Array(await response.arrayBuffer());
    return data.byteLength >= 16 ? data : null;
  } catch {
    return null;
  }
}

async function writeCachedMedia(key: string, data: Uint8Array): Promise<void> {
  const request = mediaCacheRequest(key);
  if (!request) return;
  try {
    const cache = await caches.open(MEDIA_CACHE_NAME);
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    await cache.put(
      request,
      new Response(copy, { headers: { 'Content-Type': 'application/octet-stream' } }),
    );
    const keys = await cache.keys();
    if (keys.length > MEDIA_CACHE_MAX_ENTRIES) {
      for (const old of keys.slice(0, keys.length - MEDIA_CACHE_MAX_ENTRIES)) {
        await cache.delete(old);
      }
    }
  } catch {
    // Browser cache is optional. Fetch again when storage is blocked or full.
  }
}

function readBatchResponse(bytes: Uint8Array, expected: number): Array<Uint8Array | null> | null {
  if (
    bytes.byteLength < 8 ||
    bytes[0] !== 0x43 ||
    bytes[1] !== 0x4c ||
    bytes[2] !== 0x42 ||
    bytes[3] !== 0x31
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, false);
  if (count !== expected) return null;
  const out: Array<Uint8Array | null> = [];
  let offset = 8;
  for (let i = 0; i < count; i += 1) {
    if (offset + 5 > bytes.byteLength) return null;
    const failed = bytes[offset];
    offset += 1;
    const length = view.getUint32(offset, false);
    offset += 4;
    if (offset + length > bytes.byteLength) return null;
    if (failed === 0 && length >= 188) {
      out.push(bytes.slice(offset, offset + length));
    } else {
      out.push(null);
    }
    offset += length;
  }
  return offset === bytes.byteLength ? out : null;
}

function readPullResponse(bytes: Uint8Array): RelayPullResult | null {
  if (
    bytes.byteLength < 8 ||
    bytes[0] !== 0x43 ||
    bytes[1] !== 0x4c ||
    bytes[2] !== 0x42 ||
    bytes[3] !== 0x32
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(4, false);
  if (headerLength <= 0 || 8 + headerLength > bytes.byteLength) return null;
  let header: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
  } catch {
    return null;
  }
  if (!header || typeof header !== 'object') return null;
  const { playlistUrl, playlist, keys } = header as {
    playlistUrl?: unknown;
    playlist?: unknown;
    keys?: unknown;
  };
  if (
    typeof playlistUrl !== 'string' ||
    !playlistUrl.startsWith('/api/live/hls?') ||
    typeof playlist !== 'string' ||
    !Array.isArray(keys) ||
    keys.length > MAX_PULL_RESPONSE_FILES ||
    keys.some((key) => typeof key !== 'string' || key.length === 0)
  ) {
    return null;
  }
  let offset = 8 + headerLength;
  const files: RelayPullResult['files'] = [];
  for (const key of keys as string[]) {
    if (offset + 5 > bytes.byteLength) return null;
    const failed = bytes[offset];
    offset += 1;
    const length = view.getUint32(offset, false);
    offset += 4;
    if (offset + length > bytes.byteLength) return null;
    const data = failed === 0 && length >= 16 ? bytes.slice(offset, offset + length) : null;
    files.push({ key, data });
    offset += length;
  }
  if (offset !== bytes.byteLength) return null;
  return { playlistUrl, playlistText: playlist, files };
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

function resolvePlaylistUrl(value: string, baseUrl: string): string {
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return value;
  }
}

function parseMediaPlaylist(text: string, baseUrl: string): {
  entries: PlaylistEntry[];
  ended: boolean;
  mapUrl: string | null;
} {
  const lines = text.split(/\r?\n/);
  const entries: PlaylistEntry[] = [];
  let duration: number | null = null;
  let ended = false;
  let mapUrl: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#EXT-X-MAP:')) {
      const uri = /URI="([^"]+)"/.exec(trimmed)?.[1];
      if (uri) mapUrl = resolvePlaylistUrl(uri, baseUrl);
      continue;
    }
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
    entries.push({ url: resolvePlaylistUrl(trimmed, baseUrl), duration: duration ?? 2 });
    duration = null;
  }
  return { entries, ended, mapUrl };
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
      const range = parsed.searchParams.get('range');
      return `${upstream.origin}${upstream.pathname}${range ? `#range=${range}` : ''}`;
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
  private relayBase: string;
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
  private relayStallCount = 0;
  private stopped = false;
  private started = false;
  private paused = false;
  private idle = false;
  private onDemand = false;
  private direct = false;
  private directDisabled = false;
  private loopGeneration = 0;
  private pollEpoch = 0;
  private busy = false;
  private lastCaptureAt = 0;
  private pollTimer: number | null = null;
  private pollInFlight: Promise<void> | null = null;
  private emitTimer: number | null = null;
  private segments: BufferedSegment[] = [];
  private segmentMap = new Map<string, BufferedSegment>();
  private initSegment: InitSegment | null = null;
  private pendingPlaylist: { url: string; text: string } | null = null;
  private fetchQueue: BufferedSegment[] = [];
  private drainScheduled = false;
  private activeBatches = 0;
  private callbacks: HostedCallbacks;

  constructor(info: LiveSessionInfo, callbacks: HostedCallbacks, options?: { relayBase?: string }) {
    if (!info.playbackUrl) throw new Error('The live stream did not return a playback URL.');
    this.id = info.id;
    this.source = info.source === 'twitch' ? 'twitch' : 'url';
    this.title = info.title;
    this.twitchChannel = info.twitchChannel;
    this.streamTitle = info.streamTitle;
    this.playbackUrl = info.playbackUrl;
    this.relayBase = options?.relayBase?.replace(/\/+$/, '') ?? '';
    this.expiresAt = info.expiresAt;
    this.autoClip = Boolean(info.autoClip);
    this.windowSeconds = normalizeLiveWindow(info.windowSeconds);
    this.callbacks = callbacks;
  }

  /** Makes a relative relay link point at the local Node server when one is in use. */
  private relayUrl(url: string): string {
    if (!this.relayBase || !url.startsWith('/')) return url;
    return `${this.relayBase}${url}`;
  }

  /** Gets the signed path and query for one relay link. */
  private relayLink(url: string): string | null {
    if (url.startsWith('/api/live/hls?')) return url;
    try {
      const parsed = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
      if (parsed.pathname !== '/api/live/hls') return null;
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return null;
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.startLoop();
  }

  private startLoop(): void {
    if (this.stopped || this.paused) return;
    const generation = ++this.loopGeneration;
    void this.loop(generation);
  }

  stop(): void {
    this.stopped = true;
    this.onDemand = false;
    this.loopGeneration += 1;
    this.pollEpoch += 1;
    this.pollInFlight = null;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.emitTimer !== null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.clearBuffer();
  }

  private clearBuffer(): void {
    this.fetchQueue = [];
    this.segments = [];
    this.segmentMap.clear();
    this.initSegment = null;
    this.pendingPlaylist = null;
  }

  /** Stops all polling and drops the stale buffer when the browser hides the page. */
  pauseForVisibility(): void {
    if (this.stopped || this.paused) return;
    if (this.status !== 'connecting' && this.status !== 'live') return;
    this.paused = true;
    this.onDemand = false;
    this.loopGeneration += 1;
    this.pollEpoch += 1;
    this.pollInFlight = null;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.emitTimer !== null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.clearBuffer();
    this.activePlaylistUrl = null;
    this.emit();
  }

  /** Stops stream traffic once a clip is saved, so the page is idle until resumed. */
  pauseAfterClipSaved(): void {
    if (this.stopped || this.paused) return;
    this.paused = true;
    this.idle = true;
    this.onDemand = false;
    this.loopGeneration += 1;
    this.pollEpoch += 1;
    this.pollInFlight = null;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.emitTimer !== null) {
      window.clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.clearBuffer();
    this.activePlaylistUrl = null;
    this.emit();
  }

  /** Reconnects from a clean buffer after the user returns and resumes capture. */
  resume(): void {
    if (this.stopped || !this.paused) return;
    this.paused = false;
    this.idle = false;
    this.onDemand = false;
    this.pollInFlight = null;
    this.failures = 0;
    this.relayStallCount = 0;
    this.reconnecting = false;
    this.error = undefined;
    this.status = 'connecting';
    this.activePlaylistUrl = null;
    this.clearBuffer();
    this.startLoop();
    this.emit();
  }

  setAutoClip(enabled: boolean): void {
    if (this.autoClip === enabled) return;
    this.autoClip = enabled;
    if (enabled) {
      this.lastCaptureAt = 0;
      if (this.onDemand) {
        this.onDemand = false;
        this.failures = 0;
        this.relayStallCount = 0;
        this.clearBuffer();
        if (this.status === 'live') this.startLoop();
      } else {
        this.scheduleRecent();
        if (this.status === 'live' && this.pollTimer === null) this.startLoop();
      }
    } else if (this.bufferedSeconds() >= LIVE_MIN_CAPTURE_SECONDS) {
      this.enterOnDemand();
    }
    this.emit();
  }

  /** Stops polling for a manual session and clears stale media until Capture asks for a fresh window. */
  private enterOnDemand(): void {
    if (this.stopped || this.paused || this.autoClip || this.status !== 'live') return;
    this.onDemand = true;
    this.loopGeneration += 1;
    this.pollEpoch += 1;
    this.pollInFlight = null;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.busy && !this.autoCutting) this.clearBuffer();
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
      ready:
        !this.paused &&
        this.status !== 'error' &&
        (this.onDemand || rounded >= LIVE_MIN_CAPTURE_SECONDS),
      paused: this.paused,
      idle: this.idle || undefined,
      onDemand: this.onDemand || undefined,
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

  private mergeEntries(entries: PlaylistEntry[], mapUrl: string | null, schedule = true): void {
    let init: InitSegment | null = null;
    if (mapUrl) {
      const resolvedMapUrl = this.relayUrl(mapUrl);
      const key = stableSegmentKey(resolvedMapUrl);
      if (!this.initSegment || this.initSegment.key !== key) {
        if (this.initSegment) {
          // A new init segment means a new timeline, such as after an ad break.
          // Old media fragments cannot play with the new init segment.
          this.clearBuffer();
        }
        this.initSegment = { url: resolvedMapUrl, key };
      } else {
        this.initSegment.url = resolvedMapUrl;
      }
      init = this.initSegment;
    }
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
      const entryUrl = this.relayUrl(entry.url);
      const key = stableSegmentKey(entryUrl);
      const existing = this.segmentMap.get(key);
      if (existing) {
        // Keep a fresh signed link for segments that have not loaded yet.
        if (!existing.data) existing.url = entryUrl;
        continue;
      }
      const segment: BufferedSegment = {
        key,
        url: entryUrl,
        duration: entry.duration,
        init,
      };
      this.segments.push(segment);
      this.segmentMap.set(key, segment);
    }
    if (schedule) this.scheduleRecent();
    this.evictOldSegments();
  }

  /** Fetches the newest segments needed for the current capture window. */
  private scheduleRecent(): void {
    if (this.initSegment) this.scheduleInitFetch(this.initSegment);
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
      for (let i = 0; i < cut; i++) this.segmentMap.delete(this.segments[i].key);
      this.segments = this.segments.slice(cut);
    }
  }

  private scheduleInitFetch(init: InitSegment): void {
    if (this.stopped || this.paused || this.onDemand || init.data || init.fetching) return;
    if (init.failedAt && Date.now() - init.failedAt < 3000) return;
    const run = (async () => {
      try {
        let data = await readCachedMedia(init.key);
        if (!data) {
          if (this.direct) {
            data = await this.fetchDirectMedia(init.url);
            if (!data) {
              this.switchToRelay();
              if (this.stopped || this.paused || this.onDemand) return;
              await this.runPollOnce();
              if (this.stopped || this.paused || this.onDemand) return;
              data = init.data ?? (await readCachedMedia(init.key));
            }
          }
          if (!data) {
            const url = this.initSegment?.url ?? init.url;
            // Only a signed relay link can be read here. A direct URL after a
            // transport switch waits for the next relay poll instead.
            if (!this.relayLink(url)) throw new Error('Init segment link is not ready');
            const response = await fetch(this.relayUrl(url), {
              cache: 'no-store',
              signal: AbortSignal.timeout(20_000),
            });
            if (!response.ok) throw new Error(`Init segment returned ${response.status}`);
            const buffer = new Uint8Array(await response.arrayBuffer());
            if (buffer.byteLength < 16) throw new Error('Init segment is empty');
            data = buffer;
          }
        }
        init.data = data;
        init.failedAt = undefined;
        void writeCachedMedia(init.key, data);
      } catch {
        init.failedAt = Date.now();
      } finally {
        init.fetching = null;
        this.emitSoon();
      }
    })();
    init.fetching = run;
  }

  private async waitForInit(init: InitSegment, timeoutMs = 12000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopped && !this.paused) {
      if (init.data) return true;
      if (init.fetching) {
        await init.fetching;
        if (init.data) return true;
      } else {
        init.failedAt = undefined;
        this.scheduleInitFetch(init);
        await delay(150);
      }
    }
    return Boolean(init.data);
  }

  private scheduleFetch(segment: BufferedSegment): void {
    if (this.stopped || this.paused || this.onDemand || segment.data || segment.fetching || segment.queued) return;
    if (segment.failedAt && Date.now() - segment.failedAt < 3000) return;
    segment.queued = true;
    this.fetchQueue.push(segment);
    // Wait for the rest of this playlist merge so the batch is as large as possible.
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      this.drainFetchQueue();
    });
  }

  private drainFetchQueue(): void {
    if (this.stopped || this.paused || this.onDemand) return;
    while (this.activeBatches < MAX_PARALLEL_BATCHES && this.fetchQueue.length > 0) {
      const batch: BufferedSegment[] = [];
      while (batch.length < MAX_BATCH_SEGMENTS && this.fetchQueue.length > 0) {
        const segment = this.fetchQueue.shift();
        if (!segment) break;
        segment.queued = false;
        if (segment.data || segment.fetching) continue;
        batch.push(segment);
      }
      if (batch.length === 0) continue;
      this.activeBatches += 1;
      const run = this.fetchBatch(batch);
      for (const segment of batch) segment.fetching = run;
      void run.finally(() => {
        for (const segment of batch) {
          if (segment.fetching === run) segment.fetching = null;
        }
        this.activeBatches -= 1;
        this.drainFetchQueue();
        this.emitSoon();
      });
    }
  }

  private async fetchDirectMedia(url: string): Promise<Uint8Array | null> {
    if (!isTwitchMediaUrl(url)) return null;
    try {
      const response = await fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        cache: 'default',
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.byteLength < 16) return null;
      const head = new TextDecoder().decode(buffer.subarray(0, 16));
      if (head.includes('#EXTM3U')) return null;
      return buffer;
    } catch {
      return null;
    }
  }

  private async fetchDirectSegments(segments: BufferedSegment[]): Promise<BufferedSegment[]> {
    const failed: BufferedSegment[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < segments.length) {
        const index = cursor;
        cursor += 1;
        const segment = segments[index];
        if (this.stopped || this.paused || this.onDemand) return;
        const data = await this.fetchDirectMedia(segment.url);
        if (data) {
          segment.data = data;
          segment.failedAt = undefined;
          void writeCachedMedia(segment.key, data);
        } else {
          failed.push(segment);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(MAX_DIRECT_FETCHES, segments.length) }, () => worker()),
    );
    return failed;
  }

  private async fetchRelayBatch(batch: BufferedSegment[]): Promise<void> {
    const links = batch.map((segment) => this.relayLink(segment.url));
    if (links.some((link) => !link)) {
      const now = Date.now();
      for (const segment of batch) segment.failedAt = now;
      return;
    }
    try {
      const response = await fetch(this.relayUrl('/api/live/hls'), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ links }),
        cache: 'no-store',
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`Segment batch returned ${response.status}`);
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (this.stopped || this.paused || this.onDemand) return;
      const parsed = readBatchResponse(buffer, batch.length);
      if (!parsed) throw new Error('Segment batch response is not valid');
      for (let i = 0; i < batch.length; i += 1) {
        const data = parsed[i];
        if (data) {
          batch[i].data = data;
          batch[i].failedAt = undefined;
          void writeCachedMedia(batch[i].key, data);
        } else {
          batch[i].failedAt = Date.now();
        }
      }
    } catch {
      const now = Date.now();
      for (const segment of batch) {
        if (!segment.data) segment.failedAt = now;
      }
    }
  }

  /** Uses browser cache first, then direct Twitch when allowed, else the signed relay. */
  private async fetchBatch(batch: BufferedSegment[]): Promise<void> {
    const missing: BufferedSegment[] = [];
    for (const segment of batch) {
      const cached = await readCachedMedia(segment.key);
      if (cached) {
        segment.data = cached;
        segment.failedAt = undefined;
      } else {
        missing.push(segment);
      }
    }
    if (this.stopped || this.paused || this.onDemand || missing.length === 0) return;
    if (!this.direct) {
      await this.fetchRelayBatch(missing);
      return;
    }
    const failed = await this.fetchDirectSegments(missing);
    if (this.stopped || this.paused || this.onDemand || failed.length === 0) return;
    this.switchToRelay();
    try {
      // One relay request gets the playlist and the missing pieces, including these.
      await this.runPollOnce();
    } catch {
      const now = Date.now();
      for (const segment of failed) if (!segment.data) segment.failedAt = now;
    }
  }

  private async waitForSegment(segment: BufferedSegment, timeoutMs = 12000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopped && !this.paused) {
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

  private async fetchDirectPlaylist(url: string): Promise<{ text: string; url: string } | null> {
    if (!isTwitchMediaUrl(url)) return null;
    try {
      const response = await fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const text = await response.text();
      if (!text.trimStart().startsWith('#EXTM3U')) return null;
      return { text, url: response.url || url };
    } catch {
      return null;
    }
  }

  /** Tries Twitch directly from the browser and falls back to the site relay if blocked. */
  private async resolveDirectPlaylist(): Promise<boolean> {
    const upstream = relayUpstreamUrl(this.playbackUrl);
    if (!upstream || !isTwitchMediaUrl(upstream)) return false;
    const master = await this.fetchDirectPlaylist(upstream);
    if (!master) return false;
    let playlist = master;
    if (playlist.text.includes('#EXT-X-STREAM-INF:')) {
      const variant = pickVariant(parseMasterPlaylist(playlist.text));
      if (!variant) return false;
      const variantUrl = new URL(variant.url, playlist.url).toString();
      const media = await this.fetchDirectPlaylist(variantUrl);
      if (!media) return false;
      playlist = media;
    }
    this.direct = true;
    this.activePlaylistUrl = playlist.url;
    this.pendingPlaylist = { url: playlist.url, text: playlist.text };
    return true;
  }

  /** Switches from direct Twitch reads to the site relay after a failure. */
  private switchToRelay(): void {
    this.direct = false;
    this.directDisabled = true;
    this.activePlaylistUrl = null;
    this.pendingPlaylist = null;
  }

  /** Keys for media already in memory, so the relay does not send it again. */
  private relayKnownKeys(): string[] {
    const media: string[] = [];
    for (const segment of this.segments) {
      if (segment.data) media.push(segment.key);
    }
    const hasInit = Boolean(this.initSegment?.data);
    const maxMedia = hasInit ? MAX_PULL_HAVE_KEYS - 1 : MAX_PULL_HAVE_KEYS;
    const kept = media.length > maxMedia ? media.slice(media.length - maxMedia) : media;
    return hasInit && this.initSegment ? [this.initSegment.key, ...kept] : kept;
  }

  /** Fetches the playlist and its newest missing pieces in one relay request. */
  private async fetchRelayPull(playlistLink: string): Promise<RelayPullResult> {
    const response = await fetch(this.relayUrl('/api/live/hls'), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        playlist: playlistLink,
        have: this.relayKnownKeys(),
        limit: MAX_PULL_SEGMENTS,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(await responseError(response, 'Could not read the live stream.'));
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    const parsed = readPullResponse(buffer);
    if (!parsed) throw new Error('Live stream response is not valid.');
    return parsed;
  }

  private markPlaylistLive(ended: boolean): void {
    this.failures = 0;
    this.reconnecting = false;
    this.error = undefined;
    if (!this.everLive || this.status === 'connecting') {
      this.everLive = true;
      this.status = 'live';
    }
    if (ended) {
      this.status = 'ended';
    }
  }

  /** Uses one relay request for the playlist and new media pieces. */
  private async pollRelayOnce(): Promise<void> {
    if (this.stopped || this.paused) return;
    const epoch = this.pollEpoch;
    const playlistLink = this.relayLink(this.activePlaylistUrl ?? this.playbackUrl);
    if (!playlistLink) {
      throw new Error('This live stream link is not valid. Start the live stream again.');
    }
    const pulled = await this.fetchRelayPull(playlistLink);
    if (this.stopped || this.paused || epoch !== this.pollEpoch) return;
    if (!pulled.playlistText.trimStart().startsWith('#EXTM3U')) {
      throw new Error('The live stream playlist is not valid.');
    }
    this.activePlaylistUrl = this.relayUrl(pulled.playlistUrl);
    const base = absoluteUrl(this.activePlaylistUrl) ?? this.activePlaylistUrl;
    const { entries, ended, mapUrl } = parseMediaPlaylist(pulled.playlistText, base);
    if (entries.length === 0) throw new Error('The live stream has no video segments yet.');
    this.mergeEntries(entries, mapUrl, false);

    const byKey = new Map<string, Uint8Array | null>();
    for (const file of pulled.files) byKey.set(file.key, file.data);
    let receivedNewMedia = false;
    if (this.initSegment && byKey.has(this.initSegment.key)) {
      const data = byKey.get(this.initSegment.key) ?? null;
      if (data) {
        if (!this.initSegment.data) receivedNewMedia = true;
        this.initSegment.data = data;
        this.initSegment.failedAt = undefined;
        void writeCachedMedia(this.initSegment.key, data);
      } else if (!this.initSegment.data) {
        this.initSegment.failedAt = Date.now();
      }
    }
    for (const segment of this.segments) {
      if (!byKey.has(segment.key)) continue;
      const data = byKey.get(segment.key) ?? null;
      if (data) {
        if (!segment.data) receivedNewMedia = true;
        segment.data = data;
        segment.failedAt = undefined;
        void writeCachedMedia(segment.key, data);
      } else if (!segment.data) {
        segment.failedAt = Date.now();
      }
    }
    this.relayStallCount = receivedNewMedia ? 0 : this.relayStallCount + 1;
    this.scheduleRecent();
    this.markPlaylistLive(ended);
    this.emitSoon();
  }

  private async refreshTwitch(): Promise<void> {
    if (!this.twitchChannel) throw new Error('This Twitch channel is not set.');
    const response = await fetch(this.relayBase ? `${this.relayBase}/api/live/resolve` : '/api/live/resolve', {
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
    this.pendingPlaylist = null;
  }

  private async resolvePlaylist(): Promise<void> {
    if (this.stopped || this.paused) return;
    if (this.source === 'twitch' && this.expiresAt && Date.now() > this.expiresAt - 60_000) {
      await this.refreshTwitch();
    }
    if (this.stopped || this.paused) return;
    if (!this.directDisabled) {
      if (await this.resolveDirectPlaylist()) return;
      this.directDisabled = true;
      this.direct = false;
    }
  }

  /** Reads the next direct Twitch playlist, or returns null after switching to the relay. */
  private async loadPlaylistText(): Promise<string | null> {
    const active = this.activePlaylistUrl;
    if (!active) throw new Error('Could not open this live stream.');
    if (this.pendingPlaylist && this.pendingPlaylist.url === active) {
      const text = this.pendingPlaylist.text;
      this.pendingPlaylist = null;
      return text;
    }
    const direct = await this.fetchDirectPlaylist(active);
    if (direct) {
      this.activePlaylistUrl = direct.url;
      return direct.text;
    }
    this.switchToRelay();
    return null;
  }

  private async pollOnce(): Promise<void> {
    if (this.stopped || this.paused) return;
    const epoch = this.pollEpoch;
    if (!this.activePlaylistUrl && !this.directDisabled) {
      await this.resolvePlaylist();
      if (this.stopped || this.paused || epoch !== this.pollEpoch) return;
    }
    if (!this.direct) {
      await this.pollRelayOnce();
      return;
    }
    if (!this.activePlaylistUrl) throw new Error('Could not open this live stream.');
    const text = await this.loadPlaylistText();
    if (this.stopped || this.paused || epoch !== this.pollEpoch) return;
    if (text === null) {
      // Direct Twitch read failed. One relay request gets the playlist and pieces.
      await this.pollRelayOnce();
      return;
    }
    if (!text.trimStart().startsWith('#EXTM3U')) {
      throw new Error('The live stream playlist is not valid.');
    }
    const base = absoluteUrl(this.activePlaylistUrl) ?? this.activePlaylistUrl;
    const { entries, ended, mapUrl } = parseMediaPlaylist(text, base);
    if (entries.length === 0) throw new Error('The live stream has no video segments yet.');
    this.mergeEntries(entries, mapUrl);
    this.markPlaylistLive(ended);
  }

  private runPollOnce(): Promise<void> {
    if (this.pollInFlight) return this.pollInFlight;
    const run = this.pollOnce();
    this.pollInFlight = run;
    const clear = () => {
      if (this.pollInFlight === run) this.pollInFlight = null;
    };
    run.then(clear, clear);
    return run;
  }

  /** Cancels the wait between polls and fetches fresh data right away. */
  private async refreshNow(): Promise<void> {
    if (this.stopped || this.paused) return;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const generation = this.loopGeneration + 1;
    this.loopGeneration = generation;
    await this.loop(generation);
  }

  private async loop(generation: number): Promise<void> {
    if (this.stopped || this.paused || generation !== this.loopGeneration) return;
    try {
      await this.runPollOnce();
    } catch (error) {
      if (this.stopped || this.paused || generation !== this.loopGeneration) return;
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
    if (this.stopped || this.paused || generation !== this.loopGeneration) return;
    this.emit();
    if (this.status === 'error' || this.status === 'ended') return;
    if (!this.autoClip && this.bufferedSeconds() >= LIVE_MIN_CAPTURE_SECONDS) {
      this.enterOnDemand();
      return;
    }
    void this.maybeAutoCut();
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = null;
      void this.loop(generation);
    }, this.nextPollDelay());
  }

  /** Waits longer after failed or stalled relay pulls, then returns to normal polling. */
  private nextPollDelay(): number {
    const stallStep = this.relayStallCount - RELAY_STALL_POLLS + 1;
    const step = Math.max(this.failures, stallStep, 0);
    if (step === 0) return PLAYLIST_POLL_MS;
    return RELAY_BACKOFF_MS[Math.min(step - 1, RELAY_BACKOFF_MS.length - 1)];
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

  private captureBlockedError(): string | null {
    if (this.stopped) return 'This live session has ended. Start the live stream again.';
    if (this.paused) return 'Capture is paused while this tab was hidden. Resume live first.';
    if (this.status === 'error') return this.error || 'This live stream is not available any more.';
    return null;
  }

  private async cut(
    seconds: number,
    titlePrefix: string,
    options?: { refresh?: boolean },
  ): Promise<HostedClipResult> {
    const blocked = this.captureBlockedError();
    if (blocked) throw new Error(blocked);
    this.busy = true;
    try {
      if (options?.refresh) {
        await this.refreshNow();
        const refreshedBlocked = this.captureBlockedError();
        if (refreshedBlocked) throw new Error(refreshedBlocked);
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
      let chosen: BufferedSegment[] = [];
      let waited = 0;
      while (waited < 15000 && !this.stopped && !this.paused) {
        chosen = this.pickSegments(target);
        const missing = chosen.filter((segment) => !segment.data);
        if (missing.length === 0) break;
        const results = await Promise.all(missing.map((segment) => this.waitForSegment(segment, 4000)));
        if (results.every(Boolean)) break;
        waited += 1000;
        await delay(500);
      }
      if (this.paused) {
        throw new Error('Capture paused while this tab was hidden.');
      }
      if (chosen.length === 0 || chosen.some((segment) => !segment.data)) {
        throw new Error('Still buffering. Wait a moment and try again.');
      }
      const init = chosen[chosen.length - 1].init ?? null;
      const media = init ? chosen.filter((segment) => segment.init === init) : chosen;
      const total = media.reduce((sum, segment) => sum + segment.duration, 0);
      if (media.length === 0 || total < LIVE_MIN_CAPTURE_SECONDS) {
        throw new Error('Still buffering. Wait a moment and try again.');
      }
      let blob: Blob;
      if (init) {
        const ready = await this.waitForInit(init, 4000);
        if (this.paused) {
          throw new Error('Capture paused while this tab was hidden.');
        }
        if (!ready || !init.data) {
          throw new Error('Still buffering. Wait a moment and try again.');
        }
        blob = buildFmp4Clip(
          init.data,
          media.map((segment) => segment.data as Uint8Array),
        );
      } else {
        blob = await transmuxTsToMp4(media.map((segment) => segment.data as Uint8Array));
      }
      const analysis = await analyzeHostedClip(blob, total);
      const uploadId = crypto.randomUUID();
      const title = timestampTitle(titlePrefix);
      const videoUrl = URL.createObjectURL(blob);
      return {
        uploadId,
        title,
        duration: analysis.duration,
        videoUrl,
        blob,
        createdAt: Date.now(),
        analysis,
      };
    } finally {
      this.busy = false;
      if (this.onDemand) this.clearBuffer();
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
    if (this.onDemand) return this.captureOnDemand(seconds);
    return this.cut(seconds, 'Live clip', { refresh: true });
  }

  /** Fetches a fresh window only when the user asks for a manual clip. */
  private async captureOnDemand(seconds: number): Promise<HostedClipResult> {
    this.onDemand = false;
    this.loopGeneration += 1;
    this.pollEpoch += 1;
    this.pollInFlight = null;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.failures = 0;
    this.relayStallCount = 0;
    this.clearBuffer();
    this.emit();
    try {
      try {
        await this.pollOnce();
      } catch (error) {
        if (this.source !== 'twitch' || this.stopped || this.paused) throw error;
        this.reconnecting = true;
        this.emit();
        try {
          await this.refreshTwitch();
        } finally {
          this.reconnecting = false;
        }
        await this.pollOnce();
      }
      const result = await this.cut(seconds, 'Live clip');
      this.enterOnDemand();
      return result;
    } catch (error) {
      if (this.status === 'live') this.enterOnDemand();
      throw error;
    }
  }

  private async maybeAutoCut(): Promise<void> {
    if (!this.autoClip || this.stopped || this.paused || this.busy || this.autoCutting || this.status !== 'live') {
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
      if (!(error instanceof Error && /Still buffering|Capture paused/i.test(error.message))) {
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
