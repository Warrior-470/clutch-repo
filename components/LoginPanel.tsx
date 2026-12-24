'use client';

import { useEffect, useState } from 'react';
import { LogIn, Scissors } from 'lucide-react';
import { normalizeReturnTo, type ClutchAuthUser } from '@/lib/auth';

interface LoginPanelProps {
  error: string | null;
  returnTo: string;
}

interface SessionResponse {
  user?: ClutchAuthUser | null;
  twitchLoginEnabled?: boolean;
}

const ERROR_MESSAGES: Record<string, string> = {
  cancelled: 'Twitch login was cancelled. Try again.',
  expired: 'That login link expired. Try again.',
  failed: 'Could not log in with Twitch. Try again.',
  not_configured: 'Twitch login is not set up on this host yet.',
};

export default function LoginPanel({ error, returnTo }: LoginPanelProps) {
  const safeReturnTo = normalizeReturnTo(returnTo);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [twitchLoginEnabled, setTwitchLoginEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/session', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Session check failed.');
        return (await response.json()) as SessionResponse;
      })
      .then((payload) => {
        if (cancelled) return;
        if (payload.user) {
          window.location.replace(safeReturnTo);
          return;
        }
        setTwitchLoginEnabled(payload.twitchLoginEnabled === true);
        setStatus('ready');
      })
      .catch(() => {
        if (!cancelled) setStatus('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [safeReturnTo]);

  const errorMessage = error ? (ERROR_MESSAGES[error] ?? ERROR_MESSAGES.failed) : null;

  return (
    <div className="login-page">
      <div className="bg-glow bg-glow-one" aria-hidden="true" />
      <div className="bg-glow bg-glow-two" aria-hidden="true" />
      <main className="login-card" aria-busy={status === 'loading'}>
        <div className="login-brand">
          <span className="brand-mark" aria-hidden="true">
            <Scissors size={15} strokeWidth={2.8} />
          </span>
          <span className="brand-word">
            clutch<span>.</span>
          </span>
        </div>
        <p className="login-kicker">Highlight studio</p>
        <h1 className="login-title">Log in to Clutch.</h1>
        <p className="login-copy">
          Use your Twitch account to open the studio and cut clips from your streams.
        </p>

        {errorMessage && (
          <p className="login-message login-error" role="alert">
            {errorMessage}
          </p>
        )}

        {status === 'ready' && twitchLoginEnabled && (
          <a
            className="btn btn-primary login-twitch-btn"
            href={`/api/auth/twitch/start?returnTo=${encodeURIComponent(safeReturnTo)}`}
          >
            <LogIn size={17} aria-hidden="true" />
            Log in with Twitch
          </a>
        )}

        {status === 'ready' && !twitchLoginEnabled && (
          <p className="login-message">Twitch login is not set up on this host yet.</p>
        )}

        {status === 'failed' && (
          <p className="login-message login-error" role="alert">
            Could not check the login status. Check your connection and reload the page.
          </p>
        )}

        <p className="login-foot">
          Clutch never sees your Twitch password and does not post to Twitch. Twitch only shares
          your public profile.
        </p>
      </main>
    </div>
  );
}
