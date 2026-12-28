'use client';

import { useEffect, useState } from 'react';
import { LogIn, Scissors } from 'lucide-react';
import { normalizeReturnTo, type ClutchAuthUser } from '@/lib/auth';

interface LoginPanelProps {
  error: string | null;
  missing?: string | null;
  reason?: string | null;
  returnTo: string;
}

interface SessionResponse {
  user?: ClutchAuthUser | null;
  twitchLoginEnabled?: boolean;
  googleLoginEnabled?: boolean;
}

const ERROR_MESSAGES: Record<string, string> = {
  cancelled: 'Login was cancelled. Try again.',
  expired: 'That login link expired. Try again.',
  failed: 'Could not log in. Try again.',
  not_allowed: 'This account is not allowed to use Clutch.',
  not_configured: 'Login is not set up on this host yet.',
  redirect_mismatch:
    'Twitch did not accept the callback URL. Set the Twitch app OAuth Redirect URL to this site with /api/auth/twitch/callback, with no trailing slash.',
};

const MISSING_SETTING_LABELS: Record<string, string> = {
  client_id: 'TWITCH_LOGIN_CLIENT_ID',
  client_secret: 'TWITCH_LOGIN_CLIENT_SECRET',
  session_secret: 'CLUTCH_SESSION_SECRET (or CLUTCH_ACCESS_PASSWORD)',
};

export default function LoginPanel({ error, missing = null, reason = null, returnTo }: LoginPanelProps) {
  const safeReturnTo = normalizeReturnTo(returnTo);
  const safeReason = reason && /^[a-z0-9_]{1,80}$/.test(reason) ? reason : null;
  const missingSettings = (missing ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const missingLabels = missingSettings.map(
    (name) => MISSING_SETTING_LABELS[name] ?? name,
  );
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [twitchLoginEnabled, setTwitchLoginEnabled] = useState(false);
  const [googleLoginEnabled, setGoogleLoginEnabled] = useState(false);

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
        const twitchEnabled = payload.twitchLoginEnabled === true;
        const googleEnabled = payload.googleLoginEnabled === true;
        setTwitchLoginEnabled(twitchEnabled);
        setGoogleLoginEnabled(googleEnabled);
        setStatus('ready');
        if (
          error === 'not_configured' &&
          missingSettings.length === 0 &&
          (twitchEnabled || googleEnabled)
        ) {
          const url = new URL(window.location.href);
          url.searchParams.delete('error');
          url.searchParams.delete('missing');
          url.searchParams.delete('reason');
          window.history.replaceState(null, '', `${url.pathname}${url.search}`);
        }
      })
      .catch(() => {
        if (!cancelled) setStatus('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [safeReturnTo, error, missing]);

  const loginEnabled = twitchLoginEnabled || googleLoginEnabled;
  const missingDetail =
    missingLabels.length > 0
      ? `Twitch login is not set up on this host yet. Missing settings: ${missingLabels.join(', ')}.`
      : null;
  const reasonDetail = safeReason ? ` (detail: ${safeReason})` : '';
  const errorMessage =
    error === 'not_configured'
      ? missingDetail ??
        (status === 'ready' && !loginEnabled ? ERROR_MESSAGES.not_configured : null)
      : error
        ? `${ERROR_MESSAGES[error] ?? ERROR_MESSAGES.failed}${reasonDetail}`
        : null;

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
          Use your Twitch or Google account to open the studio and cut clips from your streams.
        </p>

        {errorMessage && (
          <p className="login-message login-error" role="alert">
            {errorMessage}
          </p>
        )}

        {status === 'ready' && loginEnabled && (
          <div className="login-provider-buttons">
            {twitchLoginEnabled && (
              <a
                className="btn btn-primary login-twitch-btn"
                href={`/api/auth/twitch/start?returnTo=${encodeURIComponent(safeReturnTo)}`}
              >
                <LogIn size={17} aria-hidden="true" />
                Log in with Twitch
              </a>
            )}
            {googleLoginEnabled && (
              <a
                className="btn login-google-btn"
                href={`/api/auth/google/start?returnTo=${encodeURIComponent(safeReturnTo)}`}
              >
                <LogIn size={17} aria-hidden="true" />
                Log in with Google
              </a>
            )}
          </div>
        )}

        {status === 'ready' && !loginEnabled && !errorMessage && (
          <p className="login-message">Login is not set up on this host yet.</p>
        )}

        {status === 'failed' && (
          <p className="login-message login-error" role="alert">
            Could not check the login status. Check your connection and reload the page.
          </p>
        )}

        <p className="login-foot">
          Clutch never sees your password. Login shares your basic profile. Twitch login also lets
          Clutch show the channels you follow.
        </p>
      </main>
    </div>
  );
}
