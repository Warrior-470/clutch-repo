'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkLiveUrl,
  checkTwitchChannel,
  DEFAULT_LIVE_WINDOW_SECONDS,
  LIVE_AUTO_HISTORY_LIMIT,
  LIVE_BUFFER_ENABLED,
  LIVE_CAPTURE_ENABLED,
  LIVE_WINDOW_OPTIONS,
} from '@/lib/live';
import type { LiveClipInfo, LiveSessionInfo, Moment, StreamSource } from '@/lib/types';
import {
  analyzeUpload,
  captureLiveClip,
  discardUpload,
  getActiveLiveSessions,
  getLiveStatus,
  getRuntimeMode,
  isAbortError,
  setLiveAuto,
  startLiveStream,
  stopLiveStream,
  type AppRuntime,
  type StartLiveInput,
} from '@/lib/client/api';
import { HostedLiveSession, type HostedClipResult } from '@/lib/client/hosted-live';
import {
  findLocalRelayBase,
  LocalRelayUnavailableError,
  startLocalRelaySession,
} from '@/lib/client/local-relay';
import {
  deleteSavedHostedClip,
  getActiveHostedClipId,
  getSavedHostedClip,
  listSavedHostedClipSummaries,
  saveHostedClip,
  setActiveHostedClipId,
  type SavedHostedClipSummary,
  type StoredHostedClip,
} from '@/lib/client/hosted-clip-store';
import { clipEditsKeyForUpload, deleteClipEdits } from '@/lib/client/clip-edits';
import { getActiveUploadId, setActiveUploadId } from '@/lib/client/upload-store';

export interface StartLiveRequest {
  kind: 'twitch' | 'url';
  value: string;
  autoClip: boolean;
}

interface UseLiveCaptureOptions {
  /** Upload currently shown in the studio, if any. It is deleted after a new live clip is ready. */
  currentUploadId?: string;
  onCaptured: (source: StreamSource, moments: Moment[], sessionId: string) => void;
  /** Called for each clip that auto-clip cut and Clutch finished reading. Returns true when it opened in the Studio. */
  onAutoCaptured: (source: StreamSource, moments: Moment[], sessionId: string) => boolean;
  /** Called when the hosted live engine drops an auto clip from its history. */
  onAutoClipRemoved?: (uploadId: string) => void;
  onStarted: () => void;
  onToast: (message: string) => void;
}

interface HostedClipEntry {
  url: string;
  sessionId: string;
  manual: boolean;
  retired: boolean;
}

function momentCountLabel(count: number): string {
  return `${count} moment${count === 1 ? '' : 's'}`;
}

function isActiveSession(session: LiveSessionInfo): boolean {
  return (
    (session.status === 'connecting' || session.status === 'live') &&
    !session.paused &&
    !session.idle
  );
}

function replaceSession(sessions: LiveSessionInfo[], info: LiveSessionInfo): LiveSessionInfo[] {
  return sessions.map((session) => (session.id === info.id ? info : session));
}

function clipSourceFromAnalysis(
  clip: Pick<LiveClipInfo, 'title' | 'uploadId' | 'videoUrl'>,
  analysis: Awaited<ReturnType<typeof analyzeUpload>>,
): StreamSource {
  return {
    kind: 'upload',
    title: clip.title,
    duration: analysis.duration,
    videoUrl: clip.videoUrl,
    uploadId: clip.uploadId,
    transcript: analysis.transcript,
    evenSplit: analysis.evenSplit,
    notice: analysis.notice,
    energy: Array.isArray(analysis.energy) ? analysis.energy : [],
    live: true,
  };
}

export function useLiveCapture({
  currentUploadId,
  onCaptured,
  onAutoCaptured,
  onAutoClipRemoved,
  onStarted,
  onToast,
}: UseLiveCaptureOptions) {
  const [sessions, setSessions] = useState<LiveSessionInfo[]>([]);
  const [savedClips, setSavedClips] = useState<SavedHostedClipSummary[]>([]);
  const [runtime, setRuntime] = useState<AppRuntime | null>(null);
  const runtimeRef = useRef<AppRuntime | null>(null);
  const hostedEnginesRef = useRef<Map<string, HostedLiveSession>>(new Map());
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [capturingIds, setCapturingIds] = useState<Set<string>>(() => new Set());
  const [stoppingIds, setStoppingIds] = useState<Set<string>>(() => new Set());
  const [windowSeconds, setWindowSecondsState] = useState<number>(DEFAULT_LIVE_WINDOW_SECONDS);

  const sessionsRef = useRef<LiveSessionInfo[]>([]);
  const currentUploadIdRef = useRef(currentUploadId);
  const hostedClipsRef = useRef<Map<string, HostedClipEntry>>(new Map());
  const activeUploadIdRef = useRef<string | undefined>(currentUploadId);
  const startControllerRef = useRef<AbortController | null>(null);
  const capturingIdsRef = useRef<Set<string>>(new Set());
  const stoppingIdsRef = useRef<Set<string>>(new Set());
  const autoToggleIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  // Auto-clip clips are analyzed one at a time in the browser. The server only
  // cuts and stores them; the same analysis route reads them like normal uploads.
  const seenAutoIdsRef = useRef<Set<string>>(new Set());
  const autoQueueRef = useRef<Array<{ sessionId: string; clip: LiveClipInfo }>>([]);
  const autoProcessingRef = useRef(false);
  const savedQueueRef = useRef<Promise<void>>(Promise.resolve());
  const onCapturedRef = useRef(onCaptured);
  const onAutoCapturedRef = useRef(onAutoCaptured);
  const onAutoClipRemovedRef = useRef(onAutoClipRemoved);
  const onToastRef = useRef(onToast);

  const commitSessions = useCallback((next: LiveSessionInfo[]) => {
    sessionsRef.current = next;
    if (mountedRef.current) setSessions(next);
  }, []);

  const markCapturing = useCallback((id: string, value: boolean) => {
    const next = new Set(capturingIdsRef.current);
    if (value) next.add(id);
    else next.delete(id);
    capturingIdsRef.current = next;
    if (mountedRef.current) setCapturingIds(next);
  }, []);

  const markStopping = useCallback((id: string, value: boolean) => {
    const next = new Set(stoppingIdsRef.current);
    if (value) next.add(id);
    else next.delete(id);
    stoppingIdsRef.current = next;
    if (mountedRef.current) setStoppingIds(next);
  }, []);

  useEffect(() => {
    onCapturedRef.current = onCaptured;
    onAutoCapturedRef.current = onAutoCaptured;
    onAutoClipRemovedRef.current = onAutoClipRemoved;
    onToastRef.current = onToast;
  }, [onCaptured, onAutoCaptured, onAutoClipRemoved, onToast]);

  useEffect(() => {
    let cancelled = false;
    void getRuntimeMode()
      .then((mode) => {
        if (cancelled) return;
        runtimeRef.current = mode;
        setRuntime(mode);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep the screen on while hosted browser capture is active. Browsers may
  // release the lock when the page hides, so request it again when visible.
  const activeHostedNeedsWake = Boolean(
    (runtime === 'workers' || !LIVE_BUFFER_ENABLED) &&
      sessions.some((session) => isActiveSession(session) && !session.paused && !session.idle),
  );
  useEffect(() => {
    if (!activeHostedNeedsWake || typeof navigator === 'undefined' || !('wakeLock' in navigator)) {
      return;
    }
    let cancelled = false;
    let sentinel: WakeLockSentinel | null = null;
    const release = () => {
      const current = sentinel;
      sentinel = null;
      if (current && !current.released) void current.release().catch(() => {});
    };
    const acquire = async () => {
      if (
        cancelled ||
        sentinel ||
        typeof document === 'undefined' ||
        document.visibilityState !== 'visible'
      ) {
        return;
      }
      try {
        const next = await navigator.wakeLock.request('screen');
        if (cancelled || document.visibilityState !== 'visible') {
          void next.release().catch(() => {});
          return;
        }
        sentinel = next;
        next.addEventListener('release', () => {
          if (sentinel === next) sentinel = null;
        });
      } catch {
        // Wake lock is optional; capture still pauses cleanly when the page hides.
      }
    };
    void acquire();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void acquire();
      else release();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      release();
    };
  }, [activeHostedNeedsWake]);

  useEffect(() => {
    if ((runtime !== 'workers' && LIVE_BUFFER_ENABLED) || typeof document === 'undefined') return;
    const pauseAll = () => {
      for (const engine of hostedEnginesRef.current.values()) {
        engine.pauseForVisibility();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') pauseAll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', pauseAll);
    document.addEventListener('freeze', pauseAll);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', pauseAll);
      document.removeEventListener('freeze', pauseAll);
    };
  }, [runtime]);

  useEffect(() => {
    return () => {
      for (const engine of hostedEnginesRef.current.values()) engine.stop();
      hostedEnginesRef.current.clear();
      for (const entry of hostedClipsRef.current.values()) URL.revokeObjectURL(entry.url);
      hostedClipsRef.current.clear();
    };
  }, []);

  const registerHostedClip = useCallback(
    (clip: { uploadId: string; videoUrl: string }, sessionId: string, manual: boolean) => {
      hostedClipsRef.current.set(clip.uploadId, {
        url: clip.videoUrl,
        sessionId,
        manual,
        retired: false,
      });
    },
    [],
  );

  const persistHostedClip = useCallback(
    async (result: HostedClipResult, sessionId: string, sessionTitle: string, manual: boolean) => {
      const record: StoredHostedClip = {
        uploadId: result.uploadId,
        title: result.title,
        duration: result.duration,
        blob: result.blob,
        analysis: result.analysis,
        sessionId,
        sessionTitle,
        manual,
        createdAt: result.createdAt,
      };
      let saved = true;
      const task = savedQueueRef.current.then(async () => {
        try {
          const summaries = await saveHostedClip(record, activeUploadIdRef.current);
          if (mountedRef.current) setSavedClips(summaries);
        } catch (error) {
          saved = false;
          console.error(
            '[hosted-live] save clip failed:',
            error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
          );
        }
      });
      savedQueueRef.current = task;
      await task;
      return saved;
    },
    [],
  );

  const openStoredHostedClip = useCallback(
    async (record: StoredHostedClip): Promise<boolean> => {
      if (activeUploadIdRef.current === record.uploadId) return false;
      const existing = hostedClipsRef.current.get(record.uploadId);
      const videoUrl = existing?.url ?? URL.createObjectURL(record.blob);
      if (!existing) {
        registerHostedClip({ uploadId: record.uploadId, videoUrl }, record.sessionId, true);
      }
      const source = clipSourceFromAnalysis(
        { title: record.title, uploadId: record.uploadId, videoUrl },
        record.analysis,
      );
      onCapturedRef.current(source, record.analysis.moments, record.sessionId);
      return true;
    },
    [registerHostedClip],
  );

  const openSavedClip = useCallback(
    async (uploadId: string): Promise<void> => {
      if (!uploadId || activeUploadIdRef.current === uploadId) return;
      try {
        const record = await getSavedHostedClip(uploadId);
        if (!mountedRef.current) return;
        if (!record) {
          setSavedClips((previous) => previous.filter((clip) => clip.uploadId !== uploadId));
          onToastRef.current('That saved clip is no longer in this browser.');
          return;
        }
        await openStoredHostedClip(record);
      } catch {
        if (mountedRef.current) onToastRef.current('Could not open the saved clip. Try again.');
      }
    },
    [openStoredHostedClip],
  );

  // Browser-managed live capture saves clips in this browser after a reload or tab crash.
  useEffect(() => {
    if (!runtime || (runtime !== 'workers' && LIVE_BUFFER_ENABLED)) return;
    let cancelled = false;
    void (async () => {
      try {
        const summaries = await listSavedHostedClipSummaries();
        if (cancelled || !mountedRef.current) return;
        setSavedClips(summaries);
        if (summaries.length === 0) {
          setActiveHostedClipId(null);
          return;
        }
        // A saved upload takes priority on reload. The upload hook opens it.
        if (getActiveUploadId()) return;
        const activeId = getActiveHostedClipId();
        const target = activeId
          ? summaries.find((clip) => clip.uploadId === activeId) ?? summaries[0]
          : null;
        if (!target) return;
        if (
          currentUploadIdRef.current ||
          sessionsRef.current.length > 0 ||
          startControllerRef.current ||
          capturingIdsRef.current.size > 0
        ) {
          return;
        }
        const record = await getSavedHostedClip(target.uploadId);
        if (cancelled || !mountedRef.current || !record) return;
        if (
          currentUploadIdRef.current ||
          sessionsRef.current.length > 0 ||
          startControllerRef.current ||
          capturingIdsRef.current.size > 0
        ) {
          return;
        }
        const opened = await openStoredHostedClip(record);
        if (opened && !cancelled && mountedRef.current) {
          onToastRef.current(
            summaries.length === 1
              ? 'Restored your saved live clip.'
              : `Restored ${summaries.length} saved live clips.`,
          );
        }
      } catch {
        // The page still works when browser storage is unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [runtime, openStoredHostedClip]);

  const retireHostedClip = useCallback((uploadId: string) => {
    const entry = hostedClipsRef.current.get(uploadId);
    if (!entry) return;
    entry.retired = true;
    if (activeUploadIdRef.current === uploadId) return;
    hostedClipsRef.current.delete(uploadId);
    URL.revokeObjectURL(entry.url);
  }, []);

  const deleteSavedClip = useCallback(
    async (uploadId: string): Promise<boolean> => {
      if (!uploadId) return false;
      try {
        const summaries = await deleteSavedHostedClip(uploadId);
        deleteClipEdits(clipEditsKeyForUpload(uploadId));
        retireHostedClip(uploadId);
        onAutoClipRemovedRef.current?.(uploadId);
        if (mountedRef.current) setSavedClips(summaries);
        if (activeUploadIdRef.current === uploadId) setActiveHostedClipId(null);
        return true;
      } catch (error) {
        console.error(
          '[hosted-live] delete clip failed:',
          error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
        );
        if (mountedRef.current) {
          onToastRef.current('Could not delete the saved clip. Try again.');
        }
        return false;
      }
    },
    [retireHostedClip],
  );

  const retireSessionHostedClips = useCallback((sessionId: string) => {
    for (const [uploadId, entry] of [...hostedClipsRef.current]) {
      if (entry.sessionId !== sessionId) continue;
      entry.retired = true;
      if (activeUploadIdRef.current !== uploadId) {
        hostedClipsRef.current.delete(uploadId);
        URL.revokeObjectURL(entry.url);
      }
    }
  }, []);

  useEffect(() => {
    currentUploadIdRef.current = currentUploadId;
    const previous = activeUploadIdRef.current;
    activeUploadIdRef.current = currentUploadId;
    const previousWasHosted = Boolean(previous && hostedClipsRef.current.has(previous));
    if (currentUploadId && hostedClipsRef.current.has(currentUploadId)) {
      setActiveHostedClipId(currentUploadId);
      setActiveUploadId(null);
    } else if (previousWasHosted) {
      setActiveHostedClipId(null);
    }
    if (previous && previous !== currentUploadId) {
      const prev = hostedClipsRef.current.get(previous);
      if (prev && (prev.manual || prev.retired)) {
        hostedClipsRef.current.delete(previous);
        URL.revokeObjectURL(prev.url);
      }
    }
    for (const [uploadId, entry] of [...hostedClipsRef.current]) {
      if (entry.retired && uploadId !== currentUploadId) {
        hostedClipsRef.current.delete(uploadId);
        URL.revokeObjectURL(entry.url);
      }
    }
  }, [currentUploadId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startControllerRef.current?.abort();
    };
  }, []);

  const drainAutoQueue = useCallback(async () => {
    if (autoProcessingRef.current) return;
    autoProcessingRef.current = true;
    try {
      while (autoQueueRef.current.length > 0) {
        const item = autoQueueRef.current.shift();
        if (!item) break;
        const stillOpen = () =>
          sessionsRef.current.some((session) => session.id === item.sessionId) &&
          !stoppingIdsRef.current.has(item.sessionId);
        if (!stillOpen()) continue;
        try {
          const analysis = await analyzeUpload(item.clip.uploadId, AbortSignal.timeout(180_000));
          if (!mountedRef.current || !stillOpen()) continue;
          const applied = onAutoCapturedRef.current(
            clipSourceFromAnalysis(item.clip, analysis),
            analysis.moments,
            item.sessionId,
          );
          const sessionTitle =
            sessionsRef.current.find((session) => session.id === item.sessionId)?.title ??
            'another stream';
          onToastRef.current(
            applied
              ? `Auto clip ready. ${momentCountLabel(analysis.moments.length)} found. Top score ${analysis.moments[0].score}.`
              : `Auto clip ready from ${sessionTitle}. Open it from the auto clips list.`,
          );
        } catch (error) {
          if (mountedRef.current) {
            onToastRef.current(
              error instanceof Error && error.message
                ? error.message
                : 'Could not analyze an auto clip. It was skipped.',
            );
          }
        }
      }
    } finally {
      autoProcessingRef.current = false;
    }
  }, []);

  const enqueueAutoClips = useCallback(
    (info: LiveSessionInfo) => {
      const clips = (info.autoClips ?? []).slice(-LIVE_AUTO_HISTORY_LIMIT);
      let added = false;
      for (const clip of clips) {
        if (!clip || typeof clip.uploadId !== 'string') continue;
        if (seenAutoIdsRef.current.has(clip.uploadId)) continue;
        seenAutoIdsRef.current.add(clip.uploadId);
        autoQueueRef.current.push({ sessionId: info.id, clip });
        added = true;
      }
      if (added) void drainAutoQueue();
    },
    [drainAutoQueue],
  );

  // Restore active live sessions when this page opens on a new tab or device.
  useEffect(() => {
    if (!LIVE_CAPTURE_ENABLED || !LIVE_BUFFER_ENABLED || runtime !== 'node') return;
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        const active = await getActiveLiveSessions(controller.signal);
        if (
          cancelled ||
          active.length === 0 ||
          sessionsRef.current.length > 0 ||
          startControllerRef.current
        ) {
          return;
        }
        seenAutoIdsRef.current = new Set();
        autoQueueRef.current = [];
        commitSessions(active);
        const withWindow = active.find(
          (info) =>
            typeof info.windowSeconds === 'number' &&
            (LIVE_WINDOW_OPTIONS as readonly number[]).includes(info.windowSeconds),
        );
        if (withWindow?.windowSeconds !== undefined) {
          setWindowSecondsState(withWindow.windowSeconds);
        }
        for (const info of active) enqueueAutoClips(info);
      } catch (error) {
        if (cancelled || isAbortError(error)) return;
        // The page still works when there are no live sessions to restore.
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [runtime, commitSessions, enqueueAutoClips]);

  // Poll every active stream so each buffer counter stays current and ended
  // streams are detected without waiting for the next capture.
  const activeKey = sessions
    .filter(isActiveSession)
    .map((session) => session.id)
    .join(',');

  useEffect(() => {
    if (!activeKey || !LIVE_BUFFER_ENABLED || runtime !== 'node') return;

    let cancelled = false;
    let busy = false;
    const controller = new AbortController();
    const poll = async () => {
      if (busy || cancelled) return;
      busy = true;
      try {
        const ids = sessionsRef.current.filter(isActiveSession).map((session) => session.id);
        if (ids.length === 0) return;
        const results = await Promise.all(
          ids.map(async (id) => {
            try {
              return { id, info: await getLiveStatus(id, controller.signal) };
            } catch {
              return { id, info: undefined };
            }
          }),
        );
        if (cancelled) return;
        const byId = new Map<string, LiveSessionInfo | null>();
        for (const result of results) {
          if (result.info !== undefined) byId.set(result.id, result.info);
        }
        if (byId.size === 0) return;

        const next: LiveSessionInfo[] = [];
        const stopped: LiveSessionInfo[] = [];
        for (const session of sessionsRef.current) {
          if (!byId.has(session.id)) {
            next.push(session);
            continue;
          }
          const info = byId.get(session.id) ?? null;
          if (info === null) {
            if (!stoppingIdsRef.current.has(session.id)) stopped.push(session);
            continue;
          }
          next.push(info);
          enqueueAutoClips(info);
        }
        commitSessions(next);
        for (const session of stopped) {
          onToastRef.current(`${session.title} stopped.`);
        }
      } catch {
        // A single missed poll should not drop the live bars. The next poll retries.
      } finally {
        busy = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activeKey, runtime, commitSessions, enqueueAutoClips]);

  const setWindowSeconds = useCallback(
    (seconds: number, sessionId?: string) => {
      const allowed = LIVE_WINDOW_OPTIONS as readonly number[];
      if (!allowed.includes(seconds)) return;
      setWindowSecondsState(seconds);
      if (!sessionId) return;
      const current = sessionsRef.current.find((session) => session.id === sessionId);
      if (!current) return;
      const optimistic: LiveSessionInfo = { ...current, windowSeconds: seconds };
      commitSessions(replaceSession(sessionsRef.current, optimistic));
      const engine = hostedEnginesRef.current.get(sessionId);
      if (engine) {
        engine.setWindow(seconds);
        return;
      }
      void setLiveAuto(sessionId, { windowSeconds: seconds })
        .then((info) => {
          if (!mountedRef.current) return;
          if (sessionsRef.current.some((session) => session.id === sessionId)) {
            commitSessions(replaceSession(sessionsRef.current, info));
          }
        })
        .catch((error) => {
          if (!mountedRef.current) return;
          if (sessionsRef.current.some((session) => session.id === sessionId)) {
            commitSessions(replaceSession(sessionsRef.current, current));
          }
          onToast(
            error instanceof Error && error.message
              ? error.message
              : 'Could not change the capture window. Try again.',
          );
        });
    },
    [commitSessions, onToast],
  );

  const startLive = useCallback(
    async (request: StartLiveRequest) => {
      if (!LIVE_CAPTURE_ENABLED) {
        setStartError('Live capture is off for now.');
        return;
      }
      if (startControllerRef.current) return;

      const autoClip = LIVE_BUFFER_ENABLED && request.autoClip;
      let payload: StartLiveInput;
      if (request.kind === 'twitch') {
        const checked = checkTwitchChannel(request.value);
        if (!checked.ok) {
          setStartError(checked.error);
          return;
        }
        payload = { twitch: checked.channel, autoClip, windowSeconds };
      } else {
        const checked = checkLiveUrl(request.value);
        if (!checked.ok) {
          setStartError(checked.error);
          return;
        }
        payload = { url: checked.url, autoClip, windowSeconds };
      }

      const controller = new AbortController();
      startControllerRef.current = controller;
      setStartError(null);
      setStarting(true);

      try {
        const mode = runtimeRef.current ?? (await getRuntimeMode());
        runtimeRef.current = mode;
        const hostedManaged = mode === 'workers' || !LIVE_BUFFER_ENABLED;
        let localRelayBase: string | null = null;
        let info: LiveSessionInfo;
        if (mode === 'workers') {
          localRelayBase = await findLocalRelayBase();
          if (localRelayBase) {
            try {
              info = await startLocalRelaySession(localRelayBase, payload, controller.signal);
            } catch (error) {
              if (controller.signal.aborted || isAbortError(error)) throw error;
              if (!(error instanceof LocalRelayUnavailableError)) throw error;
              localRelayBase = null;
              info = await startLiveStream(payload, controller.signal);
            }
          } else {
            info = await startLiveStream(payload, controller.signal);
          }
        } else if (!LIVE_BUFFER_ENABLED) {
          // The local Node server runs on-demand capture in the browser too.
          try {
            info = await startLocalRelaySession(
              window.location.origin,
              payload,
              controller.signal,
            );
          } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) throw error;
            if (!(error instanceof LocalRelayUnavailableError)) throw error;
            info = await startLiveStream(payload, controller.signal);
          }
        } else {
          info = await startLiveStream(payload, controller.signal);
        }
        if (controller.signal.aborted) {
          if (!hostedManaged) void stopLiveStream(info.id).catch(() => {});
          return;
        }
        if (!mountedRef.current) {
          if (!hostedManaged) void stopLiveStream(info.id).catch(() => {});
          return;
        }
        if (hostedManaged) {
          if (!info.playbackUrl) throw new Error('The live stream did not return a playback URL.');
          const sessionId = info.id;
          const engine = new HostedLiveSession(
            info,
            {
            onUpdate: (next) => {
              if (!mountedRef.current) return;
              if (!hostedEnginesRef.current.has(next.id)) return;
              if (stoppingIdsRef.current.has(next.id)) return;
              commitSessions(replaceSession(sessionsRef.current, next));
            },
            onAutoClip: (result) => {
              if (
                !mountedRef.current ||
                !hostedEnginesRef.current.has(sessionId) ||
                stoppingIdsRef.current.has(sessionId)
              ) {
                URL.revokeObjectURL(result.videoUrl);
                return;
              }
              registerHostedClip(result, sessionId, false);
              const sessionTitle =
                sessionsRef.current.find((session) => session.id === sessionId)?.title ??
                'another stream';
              void persistHostedClip(result, sessionId, sessionTitle, false).then((saved) => {
                if (!saved && mountedRef.current) {
                  onToastRef.current(
                    'An auto clip could not be saved for reload. It is still in the live list for now.',
                  );
                }
                if (saved && mountedRef.current) {
                  const activeEngine = hostedEnginesRef.current.get(sessionId);
                  activeEngine?.pauseAfterClipSaved();
                }
              });
              const nextSource = clipSourceFromAnalysis(result, result.analysis);
              const applied = onAutoCapturedRef.current(
                nextSource,
                result.analysis.moments,
                sessionId,
              );
              onToastRef.current(
                applied
                  ? `Auto clip ready. ${momentCountLabel(result.analysis.moments.length)} found. Top score ${result.analysis.moments[0].score}.`
                  : `Auto clip ready from ${sessionTitle}. Open it from the auto clips list.`,
              );
            },
            onAutoClipEvicted: (uploadId) => {
              onAutoClipRemovedRef.current?.(uploadId);
              retireHostedClip(uploadId);
            },
            },
            { relayBase: localRelayBase ?? undefined },
          );
          hostedEnginesRef.current.set(sessionId, engine);
          const initialInfo = engine.info();
          const currentSessions = sessionsRef.current;
          commitSessions(
            currentSessions.some((session) => session.id === sessionId)
              ? replaceSession(currentSessions, initialInfo)
              : [...currentSessions, initialInfo],
          );
          engine.start();
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          if (hidden) engine.pauseForVisibility();
          onStarted();
          onToast(
            hidden
              ? 'Live stream connected. Capture is paused while this tab is hidden.'
              : LIVE_BUFFER_ENABLED
                ? 'Live stream connected. Buffer is filling.'
                : 'Live stream connected. Press Capture for the latest window.',
          );
          return;
        }
        const existing = sessionsRef.current;
        const next = existing.some((session) => session.id === info.id)
          ? replaceSession(existing, info)
          : [...existing, info];
        commitSessions(next);
        enqueueAutoClips(info);
        onStarted();
        onToast(
          info.ready
            ? info.autoClip
              ? 'Live stream connected. Auto-clip is on.'
              : 'Live stream connected. Capture is ready.'
            : 'Live stream connected. Buffer is filling.',
        );
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) return;
        if (mountedRef.current) {
          setStartError(
            error instanceof Error && error.message
              ? error.message
              : 'Could not connect to this live stream.',
          );
        }
      } finally {
        if (startControllerRef.current === controller) {
          startControllerRef.current = null;
          if (mountedRef.current) setStarting(false);
        }
      }
    },
    [
      windowSeconds,
      onStarted,
      onToast,
      commitSessions,
      enqueueAutoClips,
      registerHostedClip,
      persistHostedClip,
      retireHostedClip,
    ],
  );

  const cancelStart = useCallback(() => {
    const controller = startControllerRef.current;
    if (controller) {
      controller.abort();
      startControllerRef.current = null;
    }
    setStarting(false);
    setStartError(null);
  }, []);

  const toggleAutoClip = useCallback(
    async (id: string) => {
      if (!LIVE_BUFFER_ENABLED) return;
      const current = sessionsRef.current.find((session) => session.id === id);
      if (!current || autoToggleIdsRef.current.has(id)) return;
      autoToggleIdsRef.current.add(id);
      const enable = !current.autoClip;
      const optimistic: LiveSessionInfo = { ...current, autoClip: enable };
      commitSessions(replaceSession(sessionsRef.current, optimistic));
      try {
        if (runtimeRef.current === 'workers') {
          hostedEnginesRef.current.get(id)?.setAutoClip(enable);
          onToast(
            enable
              ? 'Auto-clip is on. Clutch cuts clips by itself while you watch.'
              : 'Auto-clip is off.',
          );
          return;
        }
        const info = await setLiveAuto(id, {
          enabled: enable,
          windowSeconds: current.windowSeconds ?? windowSeconds,
        });
        if (mountedRef.current && sessionsRef.current.some((session) => session.id === id)) {
          commitSessions(replaceSession(sessionsRef.current, info));
          enqueueAutoClips(info);
        }
        onToast(
          enable
            ? 'Auto-clip is on. Clutch cuts clips by itself while you watch.'
            : 'Auto-clip is off.',
        );
      } catch (error) {
        if (mountedRef.current && sessionsRef.current.some((session) => session.id === id)) {
          commitSessions(replaceSession(sessionsRef.current, current));
        }
        onToast(
          error instanceof Error && error.message
            ? error.message
            : 'Could not change auto-clip. Try again.',
        );
      } finally {
        autoToggleIdsRef.current.delete(id);
      }
    },
    [windowSeconds, commitSessions, enqueueAutoClips, onToast],
  );

  const stopLive = useCallback(
    async (id: string) => {
      const current = sessionsRef.current.find((session) => session.id === id);
      if (!current || capturingIdsRef.current.has(id) || stoppingIdsRef.current.has(id)) return;
      markStopping(id, true);
      autoQueueRef.current = autoQueueRef.current.filter((item) => item.sessionId !== id);
      try {
        const engine = hostedEnginesRef.current.get(id);
        if (engine) {
          engine.stop();
          hostedEnginesRef.current.delete(id);
          retireSessionHostedClips(id);
        } else {
          await stopLiveStream(id);
        }
      } catch (error) {
        markStopping(id, false);
        onToast(
          error instanceof Error && error.message
            ? error.message
            : 'Could not stop the live stream. Try again.',
        );
        return;
      }
      commitSessions(sessionsRef.current.filter((session) => session.id !== id));
      markStopping(id, false);
      markCapturing(id, false);
      onToast(`${current.title} stopped.`);
    },
    [commitSessions, markCapturing, markStopping, onToast, retireSessionHostedClips],
  );

  const resumeLive = useCallback(
    (id: string) => {
      const engine = hostedEnginesRef.current.get(id);
      if (!engine) return;
      engine.resume();
      onToast(
        LIVE_BUFFER_ENABLED
          ? 'Live capture resumed. Buffer is filling.'
          : 'Live capture resumed. Press Capture for the latest window.',
      );
    },
    [onToast],
  );

  const captureLive = useCallback(
    async (id: string) => {
      const current = sessionsRef.current.find((session) => session.id === id);
      if (!current || capturingIdsRef.current.has(id)) return;
      if (current.paused) {
        onToast('Capture is paused. Tap Resume live first.');
        return;
      }
      if (!current.ready) {
        onToast('Still buffering. Wait a few seconds and try again.');
        return;
      }

      markCapturing(id, true);
      const seconds = current.windowSeconds ?? windowSeconds;
      const hostedEngine = hostedEnginesRef.current.get(id);
      if (hostedEngine) {
        try {
          const engine = hostedEngine;
          const result = await engine.capture(seconds);
          if (!mountedRef.current || hostedEnginesRef.current.get(id) !== engine) {
            URL.revokeObjectURL(result.videoUrl);
            return;
          }
          const sessionTitle = current.title;
          const saved = await persistHostedClip(result, id, sessionTitle, true);
          if (!mountedRef.current || hostedEnginesRef.current.get(id) !== engine) {
            URL.revokeObjectURL(result.videoUrl);
            return;
          }
          registerHostedClip(result, id, true);
          if (saved) engine.pauseAfterClipSaved();
          const nextSource = clipSourceFromAnalysis(result, result.analysis);
          onCaptured(nextSource, result.analysis.moments, id);
          onToast(
            saved
              ? `Live clip captured. ${momentCountLabel(result.analysis.moments.length)} found. Top score ${result.analysis.moments[0].score}.`
              : `Live clip captured, but it could not be saved for reload. Use it now before closing this tab. ${momentCountLabel(result.analysis.moments.length)} found. Top score ${result.analysis.moments[0].score}.`,
          );
        } catch (error) {
          onToast(
            error instanceof Error && error.message
              ? error.message
              : 'Could not capture this live moment. Try again.',
          );
        } finally {
          markCapturing(id, false);
        }
        return;
      }
      let capturedId: string | undefined;
      try {
        let captured: Awaited<ReturnType<typeof captureLiveClip>>;
        try {
          captured = await captureLiveClip(id, seconds);
        } catch (error) {
          if (!(error instanceof Error && /already being cut/i.test(error.message))) throw error;
          onToast('Auto-clip is cutting a clip. Capture will start when it finishes.');
          for (let attempt = 0; attempt < 180; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            const info = await getLiveStatus(id, AbortSignal.timeout(5000)).catch(() => null);
            if (!info || !info.autoCutting) break;
          }
          captured = await captureLiveClip(id, seconds);
        }
        capturedId = captured.uploadId;
        const analysis = await analyzeUpload(capturedId, AbortSignal.timeout(180_000));
        const nextSource = clipSourceFromAnalysis(captured, analysis);

        const previousUploadId = currentUploadIdRef.current;
        onCaptured(nextSource, analysis.moments, id);
        if (
          previousUploadId &&
          previousUploadId !== captured.uploadId &&
          !seenAutoIdsRef.current.has(previousUploadId)
        ) {
          discardUpload(previousUploadId);
        }
        onToast(
          `Live clip captured. ${momentCountLabel(analysis.moments.length)} found. Top score ${analysis.moments[0].score}.`,
        );
      } catch (error) {
        if (capturedId) discardUpload(capturedId);
        onToast(
          error instanceof Error && error.message
            ? error.message
            : 'Could not capture this live moment. Try again.',
        );
      } finally {
        markCapturing(id, false);
      }
    },
    [windowSeconds, onCaptured, onToast, markCapturing, registerHostedClip, persistHostedClip],
  );

  return {
    sessions,
    savedClips,
    openSavedClip,
    deleteSavedClip,
    starting,
    startError,
    capturingIds,
    stoppingIds,
    windowSeconds,
    startLive,
    cancelStart,
    stopLive,
    resumeLive,
    captureLive,
    toggleAutoClip,
    setWindowSeconds,
    releaseHostedClip: retireHostedClip,
  };
}
