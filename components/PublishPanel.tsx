'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Link2, LoaderCircle, Send, Upload } from 'lucide-react';
import { formatBytes } from '@/lib/captions';
import {
  PUBLISH_CAPTION_MAX_LENGTH,
  PUBLISH_DESCRIPTION_MAX_LENGTH,
  PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE,
  checkPublishClipFit,
  getDefaultPublishPostDetails,
  getPublishPrivacyOptions,
  tiktokLimitSeconds,
  type PublishAccount,
  type PublishClip,
  type PublishPost,
  type PublishPostDetails,
  type PublishPostPrivacy,
  type PublishPrivacyOption,
  type PublishProviderId,
  type PublishRecoverableClip,
  type PublishStatus,
  type PublishTikTokLimits,
} from '@/lib/publish';
import { getRuntimeMode, isAbortError } from '@/lib/client/api';
import {
  PostPublishedClipError,
  disconnectPublishAccount,
  fetchPublishAccounts,
  fetchPublishPrivacyOptions,
  fetchPublishStatus,
  fetchRecoverableClips,
  postPublishedClip,
  publishOAuthStartUrl,
  recoverPublishedClip,
  releasePublishedClipClaim,
  uploadPublishedClip,
  type PublishRecovery,
} from '@/lib/client/publish';
import type { AspectRatioId } from '@/lib/types';

interface PublishPanelProps {
  exportUrl: string;
  fileName: string;
  title: string;
  aspectRatio?: AspectRatioId;
  duration?: number;
}

interface PublishNotice {
  text: string;
  post?: PublishPost;
}

interface TikTokPrivacyState {
  status: 'loading' | 'ready' | 'error';
  options: PublishPrivacyOption[];
  limits: PublishTikTokLimits | null;
  message: string | null;
}

function tiktokPrivacyMessage(
  provider: PublishProviderId,
  state: TikTokPrivacyState | undefined,
  privacy: PublishPostPrivacy | null,
): string | null {
  if (provider !== 'tiktok') return null;
  if (!state || state.status === 'loading') return 'Checking TikTok privacy options…';
  if (state.status === 'error') {
    return state.message ?? 'Could not load TikTok privacy options. Try again.';
  }
  if (state.options.length === 0) {
    return 'TikTok does not offer a privacy level that Clutch supports for this account.';
  }
  if (!privacy || !state.options.some((option) => option.value === privacy)) {
    return 'Choose a TikTok privacy level that this account allows.';
  }
  return null;
}

function formatTikTokLimit(seconds: number): string {
  const total = tiktokLimitSeconds(seconds);
  if (total < 60) return `${total} second${total === 1 ? '' : 's'}`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  const minuteText = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return rest === 0 ? minuteText : `${minuteText} ${rest} second${rest === 1 ? '' : 's'}`;
}

function tiktokLimitNotes(limits: PublishTikTokLimits): string[] {
  const notes = [`Max video length: ${formatTikTokLimit(limits.maxVideoPostDurationSec)}.`];
  if (limits.commentDisabled) notes.push('Comments are disabled for this account.');
  if (limits.duetDisabled) notes.push('Duets are disabled for this account.');
  if (limits.stitchDisabled) notes.push('Stitches are disabled for this account.');
  return notes;
}

function tiktokDurationMessage(
  state: TikTokPrivacyState | undefined,
  durationSeconds: number | null | undefined,
): string | null {
  if (!state || state.status !== 'ready' || !state.limits) return null;
  if (
    typeof durationSeconds !== 'number' ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= state.limits.maxVideoPostDurationSec
  ) {
    return null;
  }
  return `This clip is too long for TikTok. This account allows up to ${formatTikTokLimit(state.limits.maxVideoPostDurationSec)}. Export a shorter clip and try again.`;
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

function resolveTargetDetails(
  account: PublishAccount,
  fallbackTitle: string,
  detailsByAccount: Record<string, PublishPostDetails>,
): PublishPostDetails {
  return (
    detailsByAccount[account.id] ??
    getDefaultPublishPostDetails(account.provider, fallbackTitle)
  );
}

function planPublishTarget(
  account: PublishAccount,
  clip: Pick<PublishClip, 'title' | 'aspectRatio' | 'mimeType'> | null,
  fallbackTitle: string,
  detailsByAccount: Record<string, PublishPostDetails>,
) {
  const details = resolveTargetDetails(
    account,
    clip?.title ?? fallbackTitle,
    detailsByAccount,
  );
  const issues = clip
    ? checkPublishClipFit({
        provider: account.provider,
        aspectRatio: clip.aspectRatio,
        mimeType: clip.mimeType,
      })
    : [];
  return { account, details, issues };
}

export function PublishPanel({
  exportUrl,
  fileName,
  title,
  aspectRatio,
  duration,
}: PublishPanelProps) {
  const [status, setStatus] = useState<PublishStatus | null>(null);
  const [checked, setChecked] = useState(false);
  const [accounts, setAccounts] = useState<PublishAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadFailed, setUploadFailed] = useState(false);
  const [uploaded, setUploaded] = useState<PublishClip | null>(null);
  const [posting, setPosting] = useState(false);
  const [posted, setPosted] = useState<PublishPost[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<string[]>([]);
  const [targetDetails, setTargetDetails] = useState<Record<string, PublishPostDetails>>({});
  const [tiktokPrivacy, setTiktokPrivacy] = useState<Record<string, TikTokPrivacyState>>({});
  const tiktokPrivacyRef = useRef<Record<string, TikTokPrivacyState>>({});
  const [tiktokPrivacyReload, setTiktokPrivacyReload] = useState(0);
  const [recovery, setRecovery] = useState<PublishRecovery | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [recoverableClips, setRecoverableClips] = useState<PublishRecoverableClip[]>([]);
  const [recoveringClipId, setRecoveringClipId] = useState<string | null>(null);
  const [recoveryUrls, setRecoveryUrls] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<PublishNotice | null>(null);
  const popupTimerRef = useRef<number | null>(null);
  const popupRef = useRef<Window | null>(null);
  const postingRef = useRef(false);
  const uploadControllerRef = useRef<AbortController | null>(null);

  const stopPopupWatch = useCallback(() => {
    if (popupTimerRef.current !== null) {
      window.clearInterval(popupTimerRef.current);
      popupTimerRef.current = null;
    }
    popupRef.current = null;
  }, []);

  useEffect(
    () => () => {
      stopPopupWatch();
      uploadControllerRef.current?.abort();
    },
    [stopPopupWatch],
  );

  const refreshAccounts = useCallback(async () => {
    const next = await fetchPublishAccounts();
    setAccounts(next);
    setSelectedAccountId((previous) =>
      previous && next.some((account) => account.id === previous)
        ? previous
        : (next[0]?.id ?? null),
    );
    return next;
  }, []);

  const selectedTikTokTargetKey = accounts
    .filter(
      (account) =>
        account.provider === 'tiktok' &&
        selectedTargets.includes(account.id) &&
        !posted.some((post) => post.accountId === account.id),
    )
    .map((account) => account.id)
    .sort()
    .join(',');

  useEffect(() => {
    tiktokPrivacyRef.current = tiktokPrivacy;
  }, [tiktokPrivacy]);

  useEffect(() => {
    if (!selectedTikTokTargetKey) return;
    const pendingIds = selectedTikTokTargetKey
      .split(',')
      .filter((accountId) => tiktokPrivacyRef.current[accountId]?.status !== 'ready');
    if (pendingIds.length === 0) return;
    const controller = new AbortController();
    let active = true;
    setTiktokPrivacy((previous) => {
      const next = { ...previous };
      for (const accountId of pendingIds) {
        next[accountId] = { status: 'loading', options: [], limits: null, message: null };
      }
      return next;
    });
    const loadOptions = async () => {
      for (const accountId of pendingIds) {
        try {
          const result = await fetchPublishPrivacyOptions(accountId, controller.signal);
          if (!active) return;
          const options = result.privacyOptions;
          const limits = result.tiktokLimits;
          if (!limits) {
            setTiktokPrivacy((previous) => ({
              ...previous,
              [accountId]: {
                status: 'error',
                options: [],
                limits: null,
                message: PUBLISH_TIKTOK_MISSING_LIMIT_MESSAGE,
              },
            }));
            continue;
          }
          setTiktokPrivacy((previous) => ({
            ...previous,
            [accountId]: { status: 'ready', options, limits, message: null },
          }));
          setTargetDetails((previous) => {
            const base =
              previous[accountId] ??
              getDefaultPublishPostDetails('tiktok', uploaded?.title ?? title);
            const nextPrivacy = options.some((option) => option.value === base.privacy)
              ? base.privacy
              : (options.find((option) => option.value === 'private')?.value ?? null);
            if (nextPrivacy === base.privacy) return previous;
            return { ...previous, [accountId]: { ...base, privacy: nextPrivacy } };
          });
        } catch (loadError) {
          if (!active || (loadError instanceof DOMException && loadError.name === 'AbortError')) {
            return;
          }
          setTiktokPrivacy((previous) => ({
            ...previous,
            [accountId]: {
              status: 'error',
              options: [],
              limits: null,
              message: friendlyError(
                loadError,
                'Could not load TikTok privacy options. Try again.',
              ),
            },
          }));
        }
      }
    };
    void loadOptions();
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedTikTokTargetKey, uploaded?.title, title, tiktokPrivacyReload]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    const load = async () => {
      try {
        const mode = await getRuntimeMode();
        if (cancelled) return;
        if (mode !== 'workers') {
          setStatus({ enabled: false, providers: [] });
          return;
        }
        const nextStatus = await fetchPublishStatus(controller.signal);
        if (cancelled) return;
        setStatus(nextStatus);
        if (nextStatus.enabled) {
          setLoadingAccounts(true);
          const nextAccounts = await fetchPublishAccounts(controller.signal);
          if (cancelled) return;
          setAccounts(nextAccounts);
          setSelectedAccountId(nextAccounts[0]?.id ?? null);
          setLoadingAccounts(false);
          const nextRecoverable = await fetchRecoverableClips(controller.signal).catch(() => []);
          if (cancelled) return;
          setRecoverableClips(nextRecoverable);
        }
      } catch (loadError) {
        if (cancelled || (loadError instanceof DOMException && loadError.name === 'AbortError')) {
          return;
        }
        setError('Could not load Publish. Close this dialog and try again.');
      } finally {
        if (!cancelled) {
          setLoadingAccounts(false);
          setChecked(true);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const connect = useCallback(
    (provider: PublishProviderId) => {
      setError(null);
      setNotice(null);
      stopPopupWatch();
      const url = publishOAuthStartUrl(provider);
      const popup = window.open(url, 'clutch-publish-oauth', 'popup=yes,width=520,height=680');
      if (!popup) {
        setError('The sign-in window was blocked. Allow popups for Clutch and try again.');
        return;
      }
      popupRef.current = popup;
      setConnecting(true);
      try {
        popup.focus();
      } catch {
        // Focus is best effort.
      }
      const startedAt = Date.now();
      const knownAccounts = new Map(accounts.map((account) => [account.id, account]));
      popupTimerRef.current = window.setInterval(() => {
        const current = popupRef.current;
        if (!current || current.closed) {
          stopPopupWatch();
          setConnecting(false);
          setLoadingAccounts(true);
          void refreshAccounts()
            .then((next) => {
              if (
                next.some(
                  (account) =>
                    !knownAccounts.has(account.id) ||
                    knownAccounts.get(account.id)?.expiresAt !== account.expiresAt,
                )
              ) {
                setNotice({ text: 'Account connected.' });
              }
            })
            .catch((refreshError) => {
              setError(friendlyError(refreshError, 'Could not load connected accounts. Try again.'));
            })
            .finally(() => setLoadingAccounts(false));
          return;
        }
        if (Date.now() - startedAt > 10 * 60 * 1000) {
          current.close();
          stopPopupWatch();
          setConnecting(false);
          setError('The connection window timed out. Try again.');
        }
      }, 700);
    },
    [accounts, refreshAccounts, stopPopupWatch],
  );

  const disconnect = useCallback(
    async (accountId: string) => {
      setDisconnectingId(accountId);
      setError(null);
      setNotice(null);
      try {
        await disconnectPublishAccount(accountId);
        const next = accounts.filter((account) => account.id !== accountId);
        setAccounts(next);
        setSelectedAccountId((previous) =>
          previous === accountId ? (next[0]?.id ?? null) : previous,
        );
        setNotice({ text: 'Account removed.' });
      } catch (disconnectError) {
        setError(friendlyError(disconnectError, 'Could not remove that account. Try again.'));
      } finally {
        setDisconnectingId(null);
      }
    },
    [accounts],
  );

  const upload = useCallback(async () => {
    const selected = accounts.find((account) => account.id === selectedAccountId) ?? accounts[0];
    if (!selected || uploading || uploaded) return;
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    setUploading(true);
    setUploadProgress(0);
    setUploadFailed(false);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(exportUrl, { signal: controller.signal });
      if (!response.ok) throw new Error('The exported clip is no longer available. Export it again.');
      const blob = await response.blob();
      if (controller.signal.aborted) {
        throw new DOMException('The upload was cancelled.', 'AbortError');
      }
      if (!blob.size) throw new Error('The exported clip is empty. Export it again.');
      const clip = await uploadPublishedClip({
        accountId: selected.id,
        title,
        fileName,
        blob,
        duration,
        aspectRatio,
        signal: controller.signal,
        onProgress: (progress) => {
          if (uploadControllerRef.current === controller) setUploadProgress(progress);
        },
      });
      setUploaded(clip);
      setSelectedTargets([clip.accountId]);
      setTargetDetails({
        [clip.accountId]: getDefaultPublishPostDetails(clip.provider, clip.title),
      });
      setPosted([]);
      setRecovery(null);
    } catch (uploadError) {
      if (controller.signal.aborted || isAbortError(uploadError)) {
        setNotice({ text: 'Upload canceled.' });
        return;
      }
      setUploadFailed(true);
      setError(
        friendlyError(
          uploadError,
          'The clip could not be uploaded. Check your connection and try again.',
        ),
      );
    } finally {
      if (uploadControllerRef.current === controller) uploadControllerRef.current = null;
      setUploading(false);
      setUploadProgress(0);
    }
  }, [accounts, selectedAccountId, uploading, uploaded, exportUrl, title, fileName, duration, aspectRatio]);

  const cancelUpload = useCallback(() => {
    uploadControllerRef.current?.abort();
  }, []);

  const postToAccounts = useCallback(async () => {
    if (!uploaded || postingRef.current) return;
    const targets = accounts.filter(
      (account) =>
        selectedTargets.includes(account.id) &&
        !posted.some((post) => post.accountId === account.id),
    );
    if (targets.length === 0) return;
    postingRef.current = true;
    setPosting(true);
    setError(null);
    setNotice(null);
    const failures: string[] = [];
    const successes: PublishPost[] = [];
    try {
      for (const account of targets) {
        try {
          const target = planPublishTarget(account, uploaded, uploaded.title, targetDetails);
          const blockingFit = target.issues.find((issue) => issue.blocking);
          if (blockingFit) {
            failures.push(`${account.displayName}: ${blockingFit.message}`);
            continue;
          }
          const post = await postPublishedClip(uploaded.id, account.id, target.details);
          successes.push(post);
          setPosted((previous) => [
            ...previous.filter((item) => item.accountId !== post.accountId),
            post,
          ]);
          setRecoverableClips((previous) =>
            previous.filter(
              (clip) => !(clip.id === post.clipId && clip.accountId === post.accountId),
            ),
          );
        } catch (postError) {
          if (postError instanceof PostPublishedClipError && postError.recovery) {
            setRecovery(postError.recovery);
          }
          failures.push(
            `${account.displayName}: ${friendlyError(
              postError,
              'The clip could not be posted. Try again.',
            )}`,
          );
        }
      }
      if (successes.length > 0 && failures.length === 0) {
        setNotice({
          text: `Posted to ${successes.length} account${successes.length === 1 ? '' : 's'}.`,
        });
      } else if (failures.length > 0) {
        setError(failures.join(' '));
      }
      if (failures.length > 0) {
        try {
          const stuck = await fetchRecoverableClips();
          setRecoverableClips(stuck);
          if (stuck.some((clip) => clip.id === uploaded.id && clip.provider === 'youtube')) {
            setRecovery((previous) => previous ?? { videoId: null, videoUrl: null });
          }
        } catch {
          // Keep the post errors when the check fails.
        }
      }
    } finally {
      postingRef.current = false;
      setPosting(false);
    }
  }, [uploaded, accounts, selectedTargets, posted, targetDetails]);

  const finishRecovery = useCallback(async () => {
    if (!uploaded || !recovery || recovering) return;
    setRecovering(true);
    setError(null);
    setNotice(null);
    try {
      const post = await recoverPublishedClip(uploaded.id, {
        videoId: recovery.videoId ?? undefined,
        accountId: recovery.accountId ?? undefined,
      });
      setPosted((previous) => [
        ...previous.filter((item) => item.accountId !== post.accountId),
        post,
      ]);
      setRecovery(null);
      setRecoverableClips((previous) =>
        previous.filter(
          (clip) => !(clip.id === post.clipId && clip.accountId === post.accountId),
        ),
      );
    } catch (recoverError) {
      setError(friendlyError(recoverError, 'The post record could not be saved. Try again.'));
    } finally {
      setRecovering(false);
    }
  }, [uploaded, recovery, recovering]);

  const finishStuckRecovery = useCallback(
    async (clip: PublishRecoverableClip) => {
      const key = `${clip.id}:${clip.accountId}`;
      if (recoveringClipId) return;
      const postUrl = recoveryUrls[key]?.trim() ?? '';
      if (clip.provider !== 'youtube' && !postUrl) {
        setError('Enter the full link to the post on the platform.');
        return;
      }
      setRecoveringClipId(key);
      setError(null);
      setNotice(null);
      try {
        const post = await recoverPublishedClip(clip.id, {
          accountId: clip.accountId,
          postUrl: clip.provider === 'youtube' ? undefined : postUrl,
        });
        setRecoverableClips((previous) =>
          previous.filter(
            (item) => !(item.id === clip.id && item.accountId === clip.accountId),
          ),
        );
        setRecoveryUrls((previous) => {
          const next = { ...previous };
          delete next[key];
          return next;
        });
        setNotice({ text: 'Post record saved.', post });
      } catch (recoverError) {
        setError(
          friendlyError(recoverError, 'The post record could not be recovered. Try again.'),
        );
      } finally {
        setRecoveringClipId(null);
      }
    },
    [recoveringClipId, recoveryUrls],
  );

  const releaseStuckRecovery = useCallback(
    async (clip: PublishRecoverableClip) => {
      const key = `${clip.id}:${clip.accountId}`;
      if (recoveringClipId) return;
      const label = status?.providers.find((provider) => provider.id === clip.provider)?.label;
      const providerName = label ?? clip.provider;
      const confirmed = window.confirm(
        `Release the ${providerName} claim? Do this only after you checked ${providerName} and the post is not there.`,
      );
      if (!confirmed) return;
      setRecoveringClipId(key);
      setError(null);
      setNotice(null);
      try {
        await releasePublishedClipClaim(clip.id, clip.accountId);
        setRecoverableClips((previous) =>
          previous.filter(
            (item) => !(item.id === clip.id && item.accountId === clip.accountId),
          ),
        );
        setRecoveryUrls((previous) => {
          const next = { ...previous };
          delete next[key];
          return next;
        });
        setNotice({ text: 'Claim released. You can post this clip again.' });
      } catch (releaseError) {
        setError(friendlyError(releaseError, 'The claim could not be released. Try again.'));
      } finally {
        setRecoveringClipId(null);
      }
    },
    [recoveringClipId, status],
  );

  if (!checked || !status?.enabled) return null;

  const providerLabels = new Map(status.providers.map((provider) => [provider.id, provider.label]));
  const uploadPercent = Math.round(uploadProgress * 100);
  const clipDurationSeconds = uploaded?.durationSeconds ?? duration ?? null;
  const selectedAccount =
    accounts.find((account) => account.id === selectedAccountId) ?? accounts[0] ?? null;
  const uploadedAccount = uploaded
    ? accounts.find((account) => account.id === uploaded.accountId)
    : undefined;
  const selectedTargetAccounts = accounts.filter((account) =>
    selectedTargets.includes(account.id),
  );
  const postableTargetAccounts = selectedTargetAccounts.filter(
    (account) => !posted.some((post) => post.accountId === account.id),
  );
  const updateTargetDetails = (
    account: PublishAccount,
    patch: Partial<PublishPostDetails>,
  ) => {
    setTargetDetails((previous) => {
      const base = resolveTargetDetails(account, uploaded?.title ?? title, previous);
      return { ...previous, [account.id]: { ...base, ...patch } };
    });
  };
  const postableTargets = postableTargetAccounts.map((account) =>
    planPublishTarget(account, uploaded, title, targetDetails),
  );
  const hasBlockingFit = postableTargets.some((target) =>
    target.issues.some((issue) => issue.blocking),
  );
  const hasBlockingTikTokPrivacy = postableTargets.some(
    ({ account, details }) =>
      tiktokPrivacyMessage(account.provider, tiktokPrivacy[account.id], details.privacy) !==
      null,
  );
  const hasBlockingTikTokDuration = postableTargets.some(
    ({ account }) =>
      account.provider === 'tiktok' &&
      tiktokDurationMessage(tiktokPrivacy[account.id], clipDurationSeconds) !== null,
  );
  const postTargetLabel =
    postableTargetAccounts.length === 0
      ? 'Choose a target'
      : postableTargetAccounts.length === 1
        ? `Post to ${providerLabels.get(postableTargetAccounts[0].provider) ?? 'account'}`
        : `Cross-post to ${postableTargetAccounts.length} accounts`;
  const visibleRecoverableClips = recoverableClips.filter((clip) => {
    if (!uploaded || !recovery) return true;
    if (clip.id !== uploaded.id || clip.provider !== 'youtube') return true;
    return Boolean(recovery.accountId) && clip.accountId !== recovery.accountId;
  });

  return (
    <section className="publish-panel" aria-label="Publish clip">
      <div className="publish-head">
        <div>
          <span className="panel-kicker">Publish</span>
          <h3 className="publish-title">Save this clip and post it to your connected accounts.</h3>
        </div>
        <span className="publish-badge">Hosted</span>
      </div>

      {uploaded ? (
        <>
          <div className="publish-success" role="status">
            <span className="publish-success-icon" aria-hidden="true">
              <Check size={17} strokeWidth={3} />
            </span>
            <div>
              <b>{uploaded.fileName}</b>
              <span>
                Uploaded · {formatBytes(uploaded.sizeBytes)}
                {uploadedAccount ? ` · ${uploadedAccount.displayName}` : ''}
              </span>
            </div>
          </div>
          {posted.length > 0 && (
            <p className="publish-copy">
              Posted to{' '}
              {posted.map((post, index) => (
                <span key={`${post.accountId}-${post.videoId}`}>
                  {index > 0 ? ', ' : ''}
                  <a
                    className="publish-post-link"
                    href={post.videoUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {providerLabels.get(post.provider) ?? post.provider}
                  </a>
                </span>
              ))}
              .
            </p>
          )}
          {recovery && (
            <>
              <p className="publish-copy">
                YouTube may already have the clip, but the post record is not saved yet. Save
                the record to check YouTube and finish without uploading the clip again.{' '}
                {recovery.videoUrl ? (
                  <a
                    className="publish-post-link"
                    href={recovery.videoUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Check on YouTube
                  </a>
                ) : null}
              </p>
              <div className="publish-actions-row">
                <button
                  type="button"
                  className="btn btn-primary btn-sm publish-upload-btn"
                  onClick={() => void finishRecovery()}
                  disabled={recovering}
                >
                  {recovering ? (
                    <LoaderCircle size={16} className="spin" aria-hidden="true" />
                  ) : (
                    <Check size={16} aria-hidden="true" />
                  )}
                  <span>{recovering ? 'Saving…' : 'Save post record'}</span>
                </button>
              </div>
            </>
          )}
          {!recovery &&
            accounts.some(
              (account) => !posted.some((post) => post.accountId === account.id),
            ) && (
              <>
                <p className="publish-copy">
                  The clip is saved in Clutch hosting. Choose the connected accounts to post it
                  to. YouTube posts start as private. TikTok shows the privacy levels the account
                  allows.
                </p>
                <div
                  className="publish-accounts"
                  role="group"
                  aria-label="Choose post targets"
                >
                  {accounts.map((account) => {
                    const alreadyPosted = posted.some(
                      (post) => post.accountId === account.id,
                    );
                    const selected = alreadyPosted || selectedTargets.includes(account.id);
                    const label = providerLabels.get(account.provider) ?? 'Account';
                    return (
                      <div
                        key={account.id}
                        className={`publish-account${selected ? ' is-selected' : ''}`}
                      >
                        <button
                          type="button"
                          className="publish-account-pick"
                          onClick={() => {
                            const selecting = !selectedTargets.includes(account.id);
                            setSelectedTargets((previous) =>
                              selecting
                                ? [...previous, account.id]
                                : previous.filter((id) => id !== account.id),
                            );
                            if (selecting) {
                              setTargetDetails((previous) =>
                                previous[account.id]
                                  ? previous
                                  : {
                                      ...previous,
                                      [account.id]: resolveTargetDetails(
                                        account,
                                        uploaded.title,
                                        previous,
                                      ),
                                    },
                              );
                            }
                          }}
                          aria-pressed={selected}
                          disabled={posting || alreadyPosted}
                        >
                          <span className="publish-account-dot" aria-hidden="true">
                            {selected ? <Check size={11} strokeWidth={3} /> : null}
                          </span>
                          <span className="publish-account-copy">
                            <b>{account.displayName}</b>
                            <span>
                              {label}
                              {alreadyPosted ? ' · Posted' : ''}
                            </span>
                          </span>
                        </button>
                      </div>
                    );
                  })}
                </div>
                {postableTargets.length > 0 && (
                  <div className="publish-target-details">
                    {postableTargets.map(({ account, details, issues }) => {
                      const label = providerLabels.get(account.provider) ?? account.provider;
                      const tiktokState =
                        account.provider === 'tiktok' ? tiktokPrivacy[account.id] : undefined;
                      const privacyOptions =
                        account.provider === 'tiktok'
                          ? tiktokState?.status === 'ready'
                            ? tiktokState.options
                            : []
                          : getPublishPrivacyOptions(account.provider);
                      const privacyMessage = tiktokPrivacyMessage(
                        account.provider,
                        tiktokState,
                        details.privacy,
                      );
                      const hasValidPrivacy = Boolean(
                        details.privacy &&
                          privacyOptions.some((option) => option.value === details.privacy),
                      );
                      const limitNotes =
                        tiktokState?.status === 'ready' && tiktokState.limits
                          ? tiktokLimitNotes(tiktokState.limits)
                          : [];
                      const durationMessage = tiktokDurationMessage(
                        tiktokState,
                        clipDurationSeconds,
                      );
                      const allIssues = durationMessage
                        ? [...issues, { message: durationMessage, blocking: true }]
                        : issues;
                      const captionLimit = PUBLISH_CAPTION_MAX_LENGTH[account.provider];
                      const captionLabel =
                        account.provider === 'youtube'
                          ? 'Title'
                          : account.provider === 'x'
                            ? 'Post text'
                            : 'Caption';
                      return (
                        <fieldset
                          key={account.id}
                          className="publish-target-card"
                          disabled={posting}
                        >
                          <legend>
                            {label} post details · {account.displayName}
                          </legend>
                          <label className="publish-field">
                            <span>
                              {captionLabel}
                              <em>
                                {details.caption.length}/{captionLimit}
                              </em>
                            </span>
                            <input
                              type="text"
                              className="publish-input"
                              value={details.caption}
                              maxLength={captionLimit}
                              onChange={(event) =>
                                updateTargetDetails(account, { caption: event.target.value })
                              }
                            />
                          </label>
                          {account.provider === 'youtube' && (
                            <label className="publish-field">
                              <span>
                                Description
                                <em>optional</em>
                              </span>
                              <textarea
                                className="publish-input publish-textarea"
                                rows={3}
                                value={details.description}
                                maxLength={PUBLISH_DESCRIPTION_MAX_LENGTH}
                                onChange={(event) =>
                                  updateTargetDetails(account, {
                                    description: event.target.value,
                                  })
                                }
                              />
                            </label>
                          )}
                          {privacyOptions.length > 0 ? (
                            <>
                              <label className="publish-field">
                                <span>Privacy</span>
                                <select
                                  className="publish-input publish-select"
                                  value={hasValidPrivacy ? (details.privacy ?? '') : ''}
                                  onChange={(event) =>
                                    updateTargetDetails(account, {
                                      privacy: event.target.value as PublishPostPrivacy,
                                    })
                                  }
                                >
                                  {!hasValidPrivacy && (
                                    <option value="" disabled>
                                      Choose privacy
                                    </option>
                                  )}
                                  {privacyOptions.map((option) => (
                                    <option key={option.value} value={option.value}>
                                      {option.label}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              {privacyMessage && (
                                <p className="publish-field-note">{privacyMessage}</p>
                              )}
                            </>
                          ) : (
                            <>
                              <p className="publish-field-note">
                                {privacyMessage ?? 'Uses the account privacy setting.'}
                              </p>
                              {tiktokState?.status === 'error' && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  onClick={() => setTiktokPrivacyReload((value) => value + 1)}
                                >
                                  Try again
                                </button>
                              )}
                            </>
                          )}
                          {limitNotes.length > 0 && (
                            <ul className="publish-creator-limits">
                              {limitNotes.map((note) => (
                                <li key={note}>{note}</li>
                              ))}
                            </ul>
                          )}
                          {allIssues.length > 0 && (
                            <ul className="publish-fit-issues">
                              {allIssues.map((issue) => (
                                <li
                                  key={issue.message}
                                  className={issue.blocking ? 'is-block' : 'is-warn'}
                                >
                                  {issue.message}
                                </li>
                              ))}
                            </ul>
                          )}
                        </fieldset>
                      );
                    })}
                  </div>
                )}
                <div className="publish-upload-row">
                  <button
                    type="button"
                    className="btn btn-primary publish-upload-btn"
                    onClick={() => void postToAccounts()}
                    disabled={
                      posting ||
                      postableTargetAccounts.length === 0 ||
                      hasBlockingFit ||
                      hasBlockingTikTokDuration ||
                      hasBlockingTikTokPrivacy
                    }
                  >
                    {posting ? (
                      <LoaderCircle size={16} className="spin" aria-hidden="true" />
                    ) : (
                      <Send size={16} aria-hidden="true" />
                    )}
                    <span>{posting ? 'Posting…' : postTargetLabel}</span>
                  </button>
                  <span className="publish-hint">
                    {hasBlockingFit
                      ? 'Fix the clip fit issues before posting.'
                      : hasBlockingTikTokDuration
                        ? 'Shorten the clip for TikTok before posting.'
                        : hasBlockingTikTokPrivacy
                          ? 'Check the TikTok privacy options before posting.'
                          : 'Uploads the hosted clip to each selected account.'}
                  </span>
                </div>
                <div className="publish-actions-row">
                  {status.providers.map((provider) => (
                    <button
                      key={provider.id}
                      type="button"
                      className="btn btn-ghost btn-sm publish-connect"
                      onClick={() => connect(provider.id)}
                      disabled={posting || connecting}
                    >
                      <Link2 size={14} aria-hidden="true" />
                      <span>
                        {connecting ? 'Waiting for connection…' : `Reconnect ${provider.label}`}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
        </>
      ) : loadingAccounts && accounts.length === 0 ? (
        <p className="publish-copy">Checking connected accounts…</p>
      ) : (
        <>
          {accounts.length === 0 && (
            <p className="publish-copy">
              Connect a social account to upload this clip. Clutch stores the account token
              encrypted and never puts it in your browser.
            </p>
          )}

          {accounts.length > 0 && (
            <div className="publish-accounts" role="group" aria-label="Connected publish accounts">
              {accounts.map((account) => {
                const selected = account.id === selectedAccountId;
                const label = providerLabels.get(account.provider) ?? 'Account';
                const busy = disconnectingId === account.id;
                const handle = account.handle
                  ? account.handle.startsWith('@')
                    ? account.handle
                    : `@${account.handle}`
                  : label;
                return (
                  <div
                    key={account.id}
                    className={`publish-account${selected ? ' is-selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="publish-account-pick"
                      onClick={() => {
                        if (account.id !== selectedAccountId) setUploadFailed(false);
                        setSelectedAccountId(account.id);
                      }}
                      aria-pressed={selected}
                      disabled={uploading || busy}
                    >
                      <span className="publish-account-dot" aria-hidden="true">
                        {selected ? <Check size={11} strokeWidth={3} /> : null}
                      </span>
                      <span className="publish-account-copy">
                        <b>{account.displayName}</b>
                        <span>{handle}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => void disconnect(account.id)}
                      disabled={uploading || busy}
                    >
                      {busy ? 'Removing…' : 'Remove'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="publish-actions-row">
            {status.providers.map((provider) => (
              <button
                key={provider.id}
                type="button"
                className="btn btn-ghost btn-sm publish-connect"
                onClick={() => connect(provider.id)}
                disabled={uploading || connecting}
              >
                <Link2 size={14} aria-hidden="true" />
                <span>
                  {connecting
                    ? 'Waiting for connection…'
                    : accounts.length > 0
                      ? `Connect another ${provider.label}`
                      : `Connect ${provider.label}`}
                </span>
              </button>
            ))}
          </div>

          <div className="publish-upload-row">
            <button
              type="button"
              className="btn btn-primary publish-upload-btn"
              onClick={() => void upload()}
              disabled={!selectedAccount || uploading || connecting}
            >
              {uploading ? (
                <LoaderCircle size={16} className="spin" aria-hidden="true" />
              ) : (
                <Upload size={16} aria-hidden="true" />
              )}
              <span>
                {uploading ? 'Uploading clip…' : uploadFailed ? 'Retry upload' : 'Upload clip'}
              </span>
            </button>
            {uploading && (
              <button
                type="button"
                className="btn btn-ghost publish-upload-btn"
                onClick={cancelUpload}
              >
                Cancel
              </button>
            )}
            <span className="publish-hint">
              {uploading
                ? 'Keep this tab open. Cancel stops the upload.'
                : uploadFailed
                  ? 'The last upload failed. Retry upload or choose another account.'
                  : selectedAccount
                    ? 'Saves the clip to Clutch hosting. You can cross-post it next.'
                    : 'Connect an account to upload.'}
            </span>
          </div>
          {uploading && (
            <div className="progress-block publish-upload-progress">
              <div
                className="progress-track"
                role="progressbar"
                aria-label="Clip upload progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={uploadPercent > 0 ? uploadPercent : undefined}
              >
                <span
                  className={uploadPercent > 0 ? '' : 'is-indeterminate'}
                  style={
                    uploadPercent > 0 ? { width: `${Math.max(5, uploadPercent)}%` } : undefined
                  }
                />
              </div>
              <div className="progress-meta">
                <span>
                  {uploadPercent > 0 ? `Uploading clip ${uploadPercent}%` : 'Preparing clip…'}
                </span>
                <span>{selectedAccount ? `To ${selectedAccount.displayName}` : ''}</span>
              </div>
            </div>
          )}
        </>
      )}

      {visibleRecoverableClips.length > 0 && (
        <div className="publish-recoverable">
          <p className="publish-copy">
            Some posts are still waiting to be checked. Check the platform first. Paste the
            post link to save it, or release the claim if the post is not there.
          </p>
          {visibleRecoverableClips.map((clip) => {
              const key = `${clip.id}:${clip.accountId}`;
              const label = providerLabels.get(clip.provider) ?? 'platform';
              const account = accounts.find((item) => item.id === clip.accountId);
              const busy = recoveringClipId === key;
              return (
                <div key={key} className="publish-account">
                  <span className="publish-account-copy">
                    <b>{clip.fileName}</b>
                    <span>
                      {label}
                      {account ? ` · ${account.displayName}` : ''} · post needs checking
                    </span>
                  </span>
                  {clip.provider === 'youtube' ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm publish-upload-btn"
                      onClick={() => void finishStuckRecovery(clip)}
                      disabled={recoveringClipId !== null}
                    >
                      {busy ? (
                        <LoaderCircle size={16} className="spin" aria-hidden="true" />
                      ) : (
                        <Check size={16} aria-hidden="true" />
                      )}
                      <span>{busy ? 'Saving…' : 'Save post record'}</span>
                    </button>
                  ) : (
                    <>
                      <input
                        type="url"
                        className="publish-recovery-input"
                        placeholder={`Paste the ${label} post link`}
                        aria-label={`${label} post link for ${clip.fileName}`}
                        value={recoveryUrls[key] ?? ''}
                        onChange={(event) =>
                          setRecoveryUrls((previous) => ({
                            ...previous,
                            [key]: event.target.value,
                          }))
                        }
                        disabled={recoveringClipId !== null}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm publish-upload-btn"
                        onClick={() => void finishStuckRecovery(clip)}
                        disabled={
                          recoveringClipId !== null || !(recoveryUrls[key] ?? '').trim()
                        }
                      >
                        {busy ? (
                          <LoaderCircle size={16} className="spin" aria-hidden="true" />
                        ) : (
                          <Check size={16} aria-hidden="true" />
                        )}
                        <span>{busy ? 'Saving…' : 'Save post'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void releaseStuckRecovery(clip)}
                        disabled={recoveringClipId !== null}
                      >
                        Release claim
                      </button>
                    </>
                  )}
                </div>
              );
            })}
        </div>
      )}
      {notice && (
        <p
          className={notice.post ? 'publish-copy' : 'publish-notice'}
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
                Open on{' '}
                {providerLabels.get(notice.post.provider) ?? notice.post.provider}
              </a>
            </>
          ) : null}
        </p>
      )}
      {error && (
        <p className="publish-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
    </section>
  );
}
