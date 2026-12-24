'use client';

import { useEffect, useState } from 'react';
import { LogOut } from 'lucide-react';
import { authUserProvider, type ClutchAuthUser } from '@/lib/auth';

interface SessionResponse {
  user?: ClutchAuthUser | null;
}

export default function TwitchAccount() {
  const [user, setUser] = useState<ClutchAuthUser | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/session', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return null;
        return (await response.json()) as SessionResponse;
      })
      .then((payload) => {
        if (!cancelled) setUser(payload?.user ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function signOut() {
    setSigningOut(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store' });
    } catch {
      // The session cookie is cleared by the server when the call succeeds.
    } finally {
      window.location.assign('/login');
    }
  }

  if (!user) return null;
  const initial = (user.displayName || user.login).slice(0, 1).toUpperCase();
  const handle =
    authUserProvider(user) === 'google' ? user.login : `@${user.login}`;

  return (
    <div className="account-chip">
      <span className="account-avatar" aria-hidden="true">
        {user.avatarUrl ? (
          <img src={user.avatarUrl} alt="" referrerPolicy="no-referrer" />
        ) : (
          initial
        )}
      </span>
      <span className="account-meta">
        <span className="account-name">{user.displayName}</span>
        <span className="account-handle">{handle}</span>
      </span>
      <button
        type="button"
        className="account-logout"
        onClick={signOut}
        disabled={signingOut}
        aria-label="Log out of Clutch"
        title="Log out"
      >
        <LogOut size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
