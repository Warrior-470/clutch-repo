'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleAlert, ExternalLink, LoaderCircle, Users, X } from 'lucide-react';
import { authUserProvider, type ClutchAuthUser } from '@/lib/auth';
import { ModalShell } from './Modals';

interface FollowedChannel {
  id: string;
  login: string;
  displayName: string;
  followedAt: string | null;
}

interface SessionResponse {
  user?: ClutchAuthUser | null;
}

interface FollowedResponse {
  channels?: unknown;
  error?: unknown;
  code?: unknown;
}

function parseChannels(value: unknown): FollowedChannel[] {
  if (!Array.isArray(value)) return [];
  const channels: FollowedChannel[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : '';
    const login = typeof record.login === 'string' ? record.login.toLowerCase() : '';
    const displayName =
      typeof record.displayName === 'string' && record.displayName
        ? record.displayName
        : login;
    if (
      !/^[A-Za-z0-9_]{1,64}$/.test(id) ||
      !/^[a-z0-9_]{1,64}$/.test(login)
    ) {
      continue;
    }
    channels.push({
      id,
      login,
      displayName,
      followedAt: typeof record.followedAt === 'string' ? record.followedAt : null,
    });
  }
  return channels;
}

export default function FollowedChannels() {
  const [isTwitchUser, setIsTwitchUser] = useState(false);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [channels, setChannels] = useState<FollowedChannel[]>([]);
  const [error, setError] = useState('');
  const [reconnect, setReconnect] = useState(false);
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
      setChannels(parseChannels(payload.channels));
      setPhase('ready');
    } catch {
      if (controller.signal.aborted) return;
      setError('Could not load your followed channels. Check your connection and try again.');
      setPhase('error');
    }
  }, []);

  const openModal = useCallback(() => {
    setOpen(true);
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
            <button
              type="button"
              className="icon-btn modal-close"
              onClick={closeModal}
              aria-label="Close followed channels dialog"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>

          <span className="modal-kicker">Twitch</span>
          <h2 className="modal-title" id="following-modal-title">
            Followed channels.
          </h2>
          <p className="modal-copy">
            Channels you follow on Twitch, read from your signed-in account.
          </p>

          {phase === 'loading' && (
            <div className="following-status" role="status">
              <LoaderCircle size={17} className="spin" aria-hidden="true" />
              <span>Loading followed channels…</span>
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
              {channels.length === 0 ? (
                <p className="following-empty">You do not follow any channels on Twitch yet.</p>
              ) : (
                <>
                  <p className="following-count">
                    {channels.length} {channels.length === 1 ? 'channel' : 'channels'}
                  </p>
                  <ul className="following-list">
                    {channels.map((channel) => (
                      <li key={channel.id} className="followed-item">
                        <span className="followed-meta">
                          <span className="followed-name">{channel.displayName}</span>
                          <span className="followed-handle">@{channel.login}</span>
                        </span>
                        <a
                          className="followed-link"
                          href={`https://www.twitch.tv/${channel.login}`}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`Open ${channel.displayName} on Twitch`}
                          title={`Open twitch.tv/${channel.login}`}
                        >
                          <ExternalLink size={15} aria-hidden="true" />
                        </a>
                      </li>
                    ))}
                  </ul>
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
