'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  CircleAlert,
  ExternalLink,
  RefreshCw,
  Tv,
  Users,
  X,
} from 'lucide-react';
import { authUserProvider, type ClutchAuthUser } from '@/lib/auth';
import { ModalShell } from './Modals';

interface FollowedStream {
  id: string;
  login: string;
  displayName: string;
  avatarUrl: string | null;
  title: string;
  gameName: string;
  viewerCount: number;
  startedAt: string | null;
  thumbnailUrl: string | null;
}

interface FollowedOfflineChannel {
  id: string;
  login: string;
  displayName: string;
  avatarUrl: string | null;
  followedAt: string | null;
}

interface SessionResponse {
  user?: ClutchAuthUser | null;
}

interface FollowedResponse {
  live?: unknown;
  offline?: unknown;
  error?: unknown;
  code?: unknown;
}

function cleanLogin(value: unknown): string {
  return typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value) ? value : '';
}

function cleanChannelId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : '';
}

function cleanHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^https:\/\//i.test(trimmed) || trimmed.length > 512) return null;
  return trimmed;
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function parseStreams(value: unknown): FollowedStream[] {
  if (!Array.isArray(value)) return [];
  const streams: FollowedStream[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = cleanChannelId(record.id);
    const login = cleanLogin(record.login);
    if (!id || !login) continue;
    const rawViewers = Number(record.viewerCount);
    streams.push({
      id,
      login,
      displayName: cleanText(record.displayName, 128) || login,
      avatarUrl: cleanHttpUrl(record.avatarUrl),
      title: cleanText(record.title, 200),
      gameName: cleanText(record.gameName, 128),
      viewerCount: Number.isFinite(rawViewers) ? Math.max(0, Math.floor(rawViewers)) : 0,
      startedAt: typeof record.startedAt === 'string' ? record.startedAt.slice(0, 64) : null,
      thumbnailUrl: cleanHttpUrl(record.thumbnailUrl),
    });
  }
  return streams;
}

function parseOfflineChannels(value: unknown): FollowedOfflineChannel[] {
  if (!Array.isArray(value)) return [];
  const channels: FollowedOfflineChannel[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = cleanChannelId(record.id);
    const login = cleanLogin(record.login);
    if (!id || !login) continue;
    channels.push({
      id,
      login,
      displayName: cleanText(record.displayName, 128) || login,
      avatarUrl: cleanHttpUrl(record.avatarUrl),
      followedAt: typeof record.followedAt === 'string' ? record.followedAt.slice(0, 64) : null,
    });
  }
  return channels;
}

function thumbUrl(template: string | null): string | null {
  if (!template) return null;
  return template.replace('{width}', '320').replace('{height}', '180');
}

function formatViewers(count: number): string {
  const value = Math.max(0, Math.round(count));
  return `${value.toLocaleString('en-US')} ${value === 1 ? 'viewer' : 'viewers'}`;
}

function formatUptime(startedAt: string | null, now: number): string {
  if (!startedAt) return '';
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return '';
  const total = Math.max(0, Math.floor((now - started) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatFollowDuration(followedAt: string | null, now: number): string {
  if (!followedAt) return 'Following';
  const followed = Date.parse(followedAt);
  if (!Number.isFinite(followed)) return 'Following';
  const totalMinutes = Math.max(0, Math.floor((now - followed) / 60000));
  if (totalMinutes >= 365 * 24 * 60) {
    const years = Math.floor(totalMinutes / (365 * 24 * 60));
    return `Following for ${years} ${years === 1 ? 'year' : 'years'}`;
  }
  if (totalMinutes >= 30 * 24 * 60) {
    const months = Math.floor(totalMinutes / (30 * 24 * 60));
    return `Following for ${months} ${months === 1 ? 'month' : 'months'}`;
  }
  const days = Math.floor(totalMinutes / (24 * 60));
  if (days > 0) return `Following for ${days} ${days === 1 ? 'day' : 'days'}`;
  const hours = Math.floor(totalMinutes / 60);
  if (hours > 0) return `Following for ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  return `Following for ${totalMinutes} ${totalMinutes === 1 ? 'minute' : 'minutes'}`;
}

function Avatar({
  login,
  name,
  avatarUrl,
  large = false,
}: {
  login: string;
  name: string;
  avatarUrl: string | null;
  large?: boolean;
}) {
  const initial = (name || login).slice(0, 1).toUpperCase();
  return (
    <span className={`following-avatar${large ? ' is-large' : ''}`} aria-hidden="true">
      {avatarUrl ? <img src={avatarUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : initial}
    </span>
  );
}

export default function FollowedChannels() {
  const [isTwitchUser, setIsTwitchUser] = useState(false);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [live, setLive] = useState<FollowedStream[]>([]);
  const [offline, setOffline] = useState<FollowedOfflineChannel[]>([]);
  const [offlineOpen, setOfflineOpen] = useState(false);
  const [error, setError] = useState('');
  const [reconnect, setReconnect] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/session', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return null;
        return (await response.json()) as SessionResponse;
      })
      .then((payload) => {
        if (cancelled) return;
        const user = payload?.user ?? null;
        setIsTwitchUser(Boolean(user && authUserProvider(user) === 'twitch'));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      requestRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!open || phase !== 'ready') return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, [open, phase]);

  const loadChannels = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setPhase('loading');
    setError('');
    setReconnect(false);
    try {
      const response = await fetch('/api/twitch/followed', {
        cache: 'no-store',
        signal: controller.signal,
      });
      let payload: FollowedResponse = {};
      try {
        payload = (await response.json()) as FollowedResponse;
      } catch {
        payload = {};
      }
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const code = typeof payload.code === 'string' ? payload.code : '';
        setReconnect(code === 'reconnect_required' || code === 'login_required');
        setError(
          typeof payload.error === 'string' && payload.error
            ? payload.error
            : 'Could not load your followed channels. Try again.',
        );
        setPhase('error');
        return;
      }
      setLive(parseStreams(payload.live));
      setOffline(parseOfflineChannels(payload.offline));
      setNow(Date.now());
      setPhase('ready');
    } catch {
      if (controller.signal.aborted) return;
      setError('Could not load your followed channels. Check your connection and try again.');
      setPhase('error');
    }
  }, []);

  const openModal = useCallback(() => {
    setOpen(true);
    setOfflineOpen(false);
    void loadChannels();
  }, [loadChannels]);

  const closeModal = useCallback(() => {
    requestRef.current?.abort();
    setOpen(false);
  }, []);

  if (!isTwitchUser) return null;

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost following-open-btn"
        onClick={openModal}
        aria-label="See followed Twitch channels"
      >
        <Users size={16} aria-hidden="true" />
        <span className="following-open-label">Following</span>
      </button>

      {open && (
        <ModalShell
          labelledBy="following-modal-title"
          className="modal following-modal"
          onClose={closeModal}
          closeOnBackdrop
          focusKey={open ? phase : 'closed'}
        >
          <div className="modal-top">
            <span className="modal-icon is-lime">
              <Users size={23} aria-hidden="true" />
            </span>
            <div className="following-modal-tools">
              <button
                type="button"
                className="icon-btn following-refresh"
                onClick={() => void loadChannels()}
                disabled={phase === 'loading'}
                aria-label="Refresh followed channels"
                title="Refresh"
              >
                <RefreshCw size={16} className={phase === 'loading' ? 'spin' : undefined} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn modal-close"
                onClick={closeModal}
                aria-label="Close followed channels dialog"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
          </div>

          <span className="modal-kicker">Twitch</span>
          <h2 className="modal-title" id="following-modal-title">
            Following.
          </h2>
          <p className="modal-copy">
            Live followed streams first, like a quick channel list. Open a channel on Twitch to watch,
            or use its name in Go live to clip it.
          </p>

          {phase === 'loading' && (
            <div className="following-skeleton-list" role="status" aria-label="Loading followed channels">
              {[0, 1, 2].map((item) => (
                <div className="following-skeleton-row" key={item}>
                  <span className="following-skeleton following-skeleton-thumb" />
                  <span className="following-skeleton-lines">
                    <span className="following-skeleton following-skeleton-line is-name" />
                    <span className="following-skeleton following-skeleton-line" />
                    <span className="following-skeleton following-skeleton-line is-medium" />
                    <span className="following-skeleton following-skeleton-line is-short" />
                  </span>
                </div>
              ))}
              <span className="visually-hidden">Loading followed channels…</span>
            </div>
          )}

          {phase === 'error' && (
            <>
              <p className="live-error following-error" role="alert">
                <CircleAlert size={15} aria-hidden="true" />
                <span>{error}</span>
              </p>
              {reconnect ? (
                <div className="following-actions">
                  <a className="btn btn-primary" href="/api/auth/twitch/start?returnTo=%2F">
                    Log in with Twitch again
                  </a>
                </div>
              ) : (
                <div className="following-actions">
                  <button type="button" className="btn btn-quiet btn-sm" onClick={() => void loadChannels()}>
                    Try again
                  </button>
                </div>
              )}
            </>
          )}

          {phase === 'ready' && (
            <>
              {live.length === 0 && offline.length === 0 ? (
                <p className="following-empty">You do not follow any channels on Twitch yet.</p>
              ) : (
                <>
                  <div className="following-summary">
                    <span className="following-summary-live">
                      <i aria-hidden="true" />
                      {live.length} live now
                    </span>
                    <span>{offline.length} offline</span>
                    <span className="following-summary-note">Opens on Twitch</span>
                  </div>

                  {live.length > 0 ? (
                    <ul className="following-live-list" aria-label="Live followed channels">
                      {live.map((stream) => {
                        const thumbnail = thumbUrl(stream.thumbnailUrl);
                        const uptime = formatUptime(stream.startedAt, now);
                        return (
                          <li key={stream.id}>
                            <a
                              className="following-stream-card"
                              href={`https://www.twitch.tv/${stream.login}`}
                              target="_blank"
                              rel="noreferrer"
                              title={`Open ${stream.displayName} on Twitch`}
                            >
                              <span className="following-thumb">
                                {thumbnail ? (
                                  <img
                                    src={thumbnail}
                                    alt=""
                                    loading="lazy"
                                    referrerPolicy="no-referrer"
                                  />
                                ) : (
                                  <span className="following-thumb-fallback" aria-hidden="true">
                                    <Tv size={26} />
                                  </span>
                                )}
                                {uptime && <span className="following-uptime">{uptime}</span>}
                              </span>
                              <span className="following-stream-info">
                                <span className="following-stream-head">
                                  <Avatar
                                    login={stream.login}
                                    name={stream.displayName}
                                    avatarUrl={stream.avatarUrl}
                                  />
                                  <span className="following-streamer">{stream.displayName}</span>
                                  <ExternalLink
                                    className="following-stream-link-icon"
                                    size={13}
                                    aria-hidden="true"
                                  />
                                </span>
                                <span className="following-stream-title">
                                  {stream.title || 'Live now'}
                                </span>
                                <span className="following-stream-game">
                                  {stream.gameName || 'No category'}
                                </span>
                                <span className="following-stream-viewers">
                                  {formatViewers(stream.viewerCount)}
                                </span>
                              </span>
                            </a>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="following-empty-live">No followed channels are live right now.</p>
                  )}

                  {offline.length > 0 && (
                    <section className="following-offline-section" aria-label="Offline followed channels">
                      <button
                        type="button"
                        className="following-offline-toggle"
                        aria-expanded={offlineOpen}
                        onClick={() => setOfflineOpen((previous) => !previous)}
                      >
                        <span>Offline</span>
                        <span className="following-offline-count">{offline.length}</span>
                        <ChevronDown size={16} aria-hidden="true" />
                      </button>
                      {offlineOpen && (
                        <ul className="following-offline-list">
                          {offline.map((channel) => (
                            <li key={channel.id}>
                              <a
                                className="following-offline-card"
                                href={`https://www.twitch.tv/${channel.login}`}
                                target="_blank"
                                rel="noreferrer"
                                title={`Open ${channel.displayName} on Twitch`}
                              >
                                <Avatar
                                  login={channel.login}
                                  name={channel.displayName}
                                  avatarUrl={channel.avatarUrl}
                                  large
                                />
                                <span className="following-offline-info">
                                  <span className="following-offline-name">{channel.displayName}</span>
                                  <span className="following-offline-status">
                                    {formatFollowDuration(channel.followedAt, now)}
                                  </span>
                                </span>
                                <ExternalLink
                                  className="following-offline-link-icon"
                                  size={14}
                                  aria-hidden="true"
                                />
                              </a>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  )}
                </>
              )}
              <div className="following-actions">
                <button type="button" className="btn btn-quiet" onClick={closeModal}>
                  Close
                </button>
              </div>
            </>
          )}
        </ModalShell>
      )}
    </>
  );
}
