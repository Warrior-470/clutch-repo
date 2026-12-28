'use client';

import { useCallback, useEffect, useState } from 'react';
import { Check, CircleAlert, History, LoaderCircle, X } from 'lucide-react';
import type {
  PublishHistoryEntry,
  PublishHistoryState,
  PublishPost,
  PublishPostPrivacy,
  PublishProviderId,
  PublishProviderInfo,
} from '@/lib/publish';
import { getRuntimeMode } from '@/lib/client/api';
import {
  fetchPublishHistory,
  fetchPublishStatus,
  recoverPublishedClip,
  releasePublishedClipClaim,
  retryPublishedHistoryEntry,
} from '@/lib/client/publish';
import { ModalShell } from './Modals';

const PROVIDER_LABELS: Record<PublishProviderId, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  x: 'X',
};

const STATE_LABELS: Record<PublishHistoryState, string> = {
  uploading: 'Needs checking',
  posted: 'Posted',
  failed: 'Failed',
  released: 'Released',
};

const PRIVACY_LABELS: Record<PublishPostPrivacy, string> = {
  private: 'Private',
  unlisted: 'Unlisted',
  public: 'Public',
};

interface HistoryNotice {
  text: string;
  post?: PublishPost;
}

function friendlyError(error: unknown, fallback: string): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return 'The upload timed out. Try a shorter clip or a better connection.';
  }
  if (error instanceof Error && error.message) {
    if (/failed to fetch|networkerror|load failed/i.test(error.message)) return fallback;
    return error.message;
  }
  return fallback;
}

function formatAccount(entry: PublishHistoryEntry): string {
  const handle = entry.accountHandle
    ? entry.accountHandle.startsWith('@')
      ? entry.accountHandle
      : `@${entry.accountHandle}`
    : '';
  return handle ? `${entry.accountDisplayName} (${handle})` : entry.accountDisplayName;
}

export function PublishHistory() {
  const [enabled, setEnabled] = useState(false);
  const [providers, setProviders] = useState<PublishProviderInfo[]>([]);
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<PublishHistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<HistoryNotice | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [recoveryUrls, setRecoveryUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const mode = await getRuntimeMode();
        if (cancelled || mode !== 'workers') return;
        const nextStatus = await fetchPublishStatus();
        if (cancelled || !nextStatus.enabled) return;
        setProviders(nextStatus.providers);
        setEnabled(true);
      } catch {
        // Keep history hidden when Publish cannot be reached.
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    setError(null);
    try {
      const next = await fetchPublishHistory();
      setEntries(next);
    } catch (loadFailure) {
      setError(friendlyError(loadFailure, 'Could not load publish history. Try again.'));
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  const openHistory = useCallback(() => {
    setOpen(true);
    setNotice(null);
    setError(null);
    void loadHistory();
  }, [loadHistory]);

  const providerLabel = useCallback(
    (provider: PublishProviderId) =>
      providers.find((item) => item.id === provider)?.label ??
      PROVIDER_LABELS[provider] ??
      provider,
    [providers],
  );

  const retryEntry = useCallback(
    async (entry: PublishHistoryEntry) => {
      if (busyKey) return;
      const key = `${entry.id}:retry`;
      setBusyKey(key);
      setError(null);
      setNotice(null);
      try {
        const post = await retryPublishedHistoryEntry(entry.id);
        setNotice({ text: 'Post retried and saved.', post });
        await loadHistory();
      } catch (retryFailure) {
        setError(friendlyError(retryFailure, 'The post could not be retried. Try again.'));
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, loadHistory],
  );

  const finishRecovery = useCallback(
    async (entry: PublishHistoryEntry) => {
      if (busyKey) return;
      const key = `${entry.id}:recover`;
      const postUrl = recoveryUrls[entry.id]?.trim() ?? '';
      if (entry.provider !== 'youtube' && !postUrl) {
        setError('Enter the full link to the post on the platform.');
        return;
      }
      setBusyKey(key);
      setError(null);
      setNotice(null);
      try {
        const post = await recoverPublishedClip(entry.clipId, {
          accountId: entry.accountId,
          postUrl: entry.provider === 'youtube' ? undefined : postUrl,
        });
        setRecoveryUrls((previous) => {
          const next = { ...previous };
          delete next[entry.id];
          return next;
        });
        setNotice({ text: 'Post record saved.', post });
        await loadHistory();
      } catch (recoverFailure) {
        setError(
          friendlyError(recoverFailure, 'The post record could not be recovered. Try again.'),
        );
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, loadHistory, recoveryUrls],
  );

  const releaseRecovery = useCallback(
    async (entry: PublishHistoryEntry) => {
      if (busyKey) return;
      const label = providerLabel(entry.provider);
      const confirmed = window.confirm(
        `Release the ${label} claim? Do this only after you checked ${label} and the post is not there.`,
      );
      if (!confirmed) return;
      const key = `${entry.id}:release`;
      setBusyKey(key);
      setError(null);
      setNotice(null);
      try {
        await releasePublishedClipClaim(entry.clipId, entry.accountId);
        setRecoveryUrls((previous) => {
          const next = { ...previous };
          delete next[entry.id];
          return next;
        });
        setNotice({ text: 'Claim released. You can post this clip again.' });
        await loadHistory();
      } catch (releaseFailure) {
        setError(friendlyError(releaseFailure, 'The claim could not be released. Try again.'));
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, loadHistory, providerLabel],
  );

  if (!enabled) return null;

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost publish-history-open"
        onClick={openHistory}
        aria-label="Open publish history"
        title="Publish history"
      >
        <History size={16} aria-hidden="true" />
        <span>Publish history</span>
      </button>
      {open ? (
        <ModalShell
          labelledBy="publish-history-title"
          className="modal publish-history-modal"
          onClose={() => setOpen(false)}
          closeOnBackdrop
          focusKey="history"
        >
      <div className="modal-top">
        <span className="modal-icon is-lime">
          <History size={23} aria-hidden="true" />
        </span>
        <button
          type="button"
          className="icon-btn modal-close"
          onClick={() => setOpen(false)}
          aria-label="Close publish history"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <span className="modal-kicker">Publish history</span>
      <h2 className="modal-title" id="publish-history-title">
        Post attempts that stay here.
      </h2>
      <p className="modal-copy">
        Every attempt stays here after the export window closes. Check the platform first.
        Retry a failed post, or recover a claim that needs checking.
      </p>

      {error && (
        <p className="publish-error publish-history-message" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
      {notice && (
        <p
          className={`${notice.post ? 'publish-copy' : 'publish-notice'} publish-history-message`}
          role="status"
        >
          {notice.text}
          {notice.post ? (
            <>
              {' '}
              <a
                className="publish-post-link"
                href={notice.post.videoUrl}
                target="_blank"
                rel="noreferrer"
              >
                Open on {providerLabel(notice.post.provider)}
              </a>
            </>
          ) : null}
        </p>
      )}

      <div className="publish-history">
        {loadingHistory && entries.length === 0 ? (
          <p className="publish-copy">Loading publish history…</p>
        ) : entries.length === 0 ? (
          <p className="publish-copy">No post attempts yet.</p>
        ) : (
          <div className="publish-history-list">
            {entries.map((entry) => {
              const label = providerLabel(entry.provider);
              const retrying = busyKey === `${entry.id}:retry`;
              const recovering = busyKey === `${entry.id}:recover`;
              const releasing = busyKey === `${entry.id}:release`;
              return (
                <article key={entry.id} className="publish-history-item">
                  <div className="publish-history-main">
                    <div className="publish-history-copy">
                      <b>{entry.fileName}</b>
                      <span className="publish-history-meta">
                        {entry.clipTitle} · {label} · {formatAccount(entry)}
                      </span>
                      {(entry.privacy || entry.caption || entry.description) && (
                        <span className="publish-history-detail">
                          {entry.privacy ? `${PRIVACY_LABELS[entry.privacy]} · ` : ''}
                          {entry.caption}
                          {entry.description ? ` — ${entry.description}` : ''}
                        </span>
                      )}
                    </div>
                    <span
                      className={`publish-history-state is-${entry.state}`}
                    >
                      {STATE_LABELS[entry.state]}
                    </span>
                  </div>

                  {entry.error && (
                    <p className="publish-history-error">
                      <CircleAlert size={12} aria-hidden="true" />
                      <span>{entry.error}</span>
                    </p>
                  )}

                  {entry.state === 'uploading' ? (
                    <div className="publish-history-actions">
                      {entry.provider === 'youtube' ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm publish-upload-btn"
                          onClick={() => void finishRecovery(entry)}
                          disabled={busyKey !== null}
                        >
                          {recovering ? (
                            <LoaderCircle size={16} className="spin" aria-hidden="true" />
                          ) : (
                            <Check size={16} aria-hidden="true" />
                          )}
                          <span>{recovering ? 'Saving…' : 'Save post record'}</span>
                        </button>
                      ) : (
                        <>
                          <input
                            type="url"
                            className="publish-recovery-input"
                            placeholder={`Paste the ${label} post link`}
                            aria-label={`${label} post link for ${entry.fileName}`}
                            value={recoveryUrls[entry.id] ?? ''}
                            onChange={(event) =>
                              setRecoveryUrls((previous) => ({
                                ...previous,
                                [entry.id]: event.target.value,
                              }))
                            }
                            disabled={busyKey !== null}
                          />
                          <button
                            type="button"
                            className="btn btn-primary btn-sm publish-upload-btn"
                            onClick={() => void finishRecovery(entry)}
                            disabled={
                              busyKey !== null || !(recoveryUrls[entry.id] ?? '').trim()
                            }
                          >
                            {recovering ? (
                              <LoaderCircle size={16} className="spin" aria-hidden="true" />
                            ) : (
                              <Check size={16} aria-hidden="true" />
                            )}
                            <span>{recovering ? 'Saving…' : 'Save post'}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => void releaseRecovery(entry)}
                            disabled={busyKey !== null}
                          >
                            {releasing ? 'Releasing…' : 'Release claim'}
                          </button>
                        </>
                      )}
                    </div>
                  ) : entry.state === 'posted' && entry.postUrl ? (
                    <div className="publish-history-actions">
                      <a
                        className="publish-post-link"
                        href={entry.postUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open on {label}
                      </a>
                    </div>
                  ) : entry.state === 'failed' || entry.state === 'released' ? (
                    <div className="publish-history-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void retryEntry(entry)}
                        disabled={busyKey !== null}
                      >
                        {retrying ? (
                          <LoaderCircle size={14} className="spin" aria-hidden="true" />
                        ) : null}
                        <span>{retrying ? 'Retrying…' : 'Retry post'}</span>
                      </button>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </div>
        </ModalShell>
      ) : null}
    </>
  );
}
