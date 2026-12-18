'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkLiveUrl,
  checkTwitchChannel,
  DEFAULT_LIVE_WINDOW_SECONDS,
  LIVE_AUTO_HISTORY_LIMIT,
  LIVE_WINDOW_OPTIONS,
} from '@/lib/live';
import type { LiveClipInfo, LiveSessionInfo, Moment, StreamSource } from '@/lib/types';
import {
  analyzeUpload,
  captureLiveClip,
  discardUpload,
  getActiveLiveSession,
  getLiveStatus,
  isAbortError,
  setLiveAuto,
  startLiveStream,
  stopLiveStream,
  type StartLiveInput,
} from '@/lib/client/api';

export interface StartLiveRequest {
  kind: 'twitch' | 'url';
  value: string;
  autoClip: boolean;
}

interface UseLiveCaptureOptions {
  /** Upload currently shown in the studio, if any. It is deleted after a new live clip is ready. */
  currentUploadId?: string;
  onCaptured: (source: StreamSource, moments: Moment[]) => void;
  /** Called for each clip that auto-clip cut and Clutch finished reading. */
  onAutoCaptured: (source: StreamSource, moments: Moment[]) => void;
  onStarted: () => void;
  onToast: (message: string) => void;
}

function momentCountLabel(count: number): string {
  return `${count} moment${count === 1 ? '' : 's'}`;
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
  onStarted,
  onToast,
}: UseLiveCaptureOptions) {
  const [session, setSession] = useState<LiveSessionInfo | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [windowSeconds, setWindowSecondsState] = useState<number>(DEFAULT_LIVE_WINDOW_SECONDS);

  const sessionRef = useRef<LiveSessionInfo | null>(null);
  const currentUploadIdRef = useRef(currentUploadId);
  const startControllerRef = useRef<AbortController | null>(null);
  const capturingRef = useRef(false);
  const stoppingRef = useRef(false);
  const autoToggleRef = useRef(false);
  const mountedRef = useRef(true);

  // Auto-clip clips are analyzed one at a time in the browser. The server only
  // cuts and stores them; the same analysis route reads them like normal uploads.
  const seenAutoIdsRef = useRef<Set<string>>(new Set());
  const autoQueueRef = useRef<Array<{ sessionId: string; clip: LiveClipInfo }>>([]);
  const autoProcessingRef = useRef(false);
  const onAutoCapturedRef = useRef(onAutoCaptured);
  const onToastRef = useRef(onToast);

  useEffect(() => {
    onAutoCapturedRef.current = onAutoCaptured;
    onToastRef.current = onToast;
  }, [onAutoCaptured, onToast]);

  useEffect(() => {
    currentUploadIdRef.current = currentUploadId;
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
        const active = sessionRef.current;
        if (!active || active.id !== item.sessionId) continue;
        try {
          const analysis = await analyzeUpload(item.clip.uploadId, AbortSignal.timeout(180_000));
          const stillActive = sessionRef.current;
          if (!mountedRef.current || !stillActive || stillActive.id !== item.sessionId) continue;
          onAutoCapturedRef.current(
            clipSourceFromAnalysis(item.clip, analysis),
            analysis.moments,
          );
          onToastRef.current(
            `Auto clip ready. ${momentCountLabel(analysis.moments.length)} found. Top score ${analysis.moments[0].score}.`,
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

  // Restore an active Twitch session when this page opens on a new tab or device.
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        const info = await getActiveLiveSession(controller.signal);
        if (cancelled || !info || sessionRef.current || startControllerRef.current) return;
        seenAutoIdsRef.current = new Set();
        autoQueueRef.current = [];
        sessionRef.current = info;
        setSession(info);
        if (
          typeof info.windowSeconds === 'number' &&
          (LIVE_WINDOW_OPTIONS as readonly number[]).includes(info.windowSeconds)
        ) {
          setWindowSecondsState(info.windowSeconds);
        }
        enqueueAutoClips(info);
      } catch (error) {
        if (cancelled || isAbortError(error)) return;
        // The page still works when there is no live session to restore.
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [enqueueAutoClips]);

  // Poll the server while a stream is live so the buffer counter stays current
  // and an ended stream is detected without waiting for the next capture.
  useEffect(() => {
    const id = session?.id;
    if (!id) return;
    if (session.status !== 'connecting' && session.status !== 'live') return;

    let cancelled = false;
    let busy = false;
    const controller = new AbortController();
    const poll = async () => {
      if (busy || cancelled) return;
      busy = true;
      try {
        const next = await getLiveStatus(id, controller.signal);
        if (!cancelled && sessionRef.current?.id === id) {
          if (next === null) {
            const locallyStopping = stoppingRef.current;
            sessionRef.current = null;
            autoQueueRef.current = [];
            if (mountedRef.current) {
              setSession(null);
              if (!locallyStopping) {
                stoppingRef.current = false;
                setStopping(false);
                onToastRef.current('The live stream stopped.');
              }
            }
            return;
          }
          sessionRef.current = next;
          setSession(next);
          enqueueAutoClips(next);
        }
      } catch {
        // A single missed poll should not drop the live bar. The next poll retries.
      } finally {
        busy = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 1000);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [session?.id, session?.status, enqueueAutoClips]);

  const setWindowSeconds = useCallback((seconds: number) => {
    const allowed = LIVE_WINDOW_OPTIONS as readonly number[];
    if (!allowed.includes(seconds)) return;
    setWindowSecondsState(seconds);
    const current = sessionRef.current;
    if (!current) return;
    void setLiveAuto(current.id, { windowSeconds: seconds })
      .then((info) => {
        if (sessionRef.current?.id === info.id && mountedRef.current) {
          sessionRef.current = info;
          setSession(info);
        }
      })
      .catch(() => {});
  }, []);

  const startLive = useCallback(
    async (request: StartLiveRequest) => {
      if (sessionRef.current || startControllerRef.current) return;

      let payload: StartLiveInput;
      if (request.kind === 'twitch') {
        const checked = checkTwitchChannel(request.value);
        if (!checked.ok) {
          setStartError(checked.error);
          return;
        }
        payload = { twitch: checked.channel, autoClip: request.autoClip, windowSeconds };
      } else {
        const checked = checkLiveUrl(request.value);
        if (!checked.ok) {
          setStartError(checked.error);
          return;
        }
        payload = { url: checked.url, autoClip: request.autoClip, windowSeconds };
      }

      const controller = new AbortController();
      startControllerRef.current = controller;
      setStartError(null);
      setStarting(true);

      try {
        const info = await startLiveStream(payload, controller.signal);
        if (controller.signal.aborted) {
          void stopLiveStream(info.id).catch(() => {});
          return;
        }
        if (!mountedRef.current) {
          void stopLiveStream(info.id).catch(() => {});
          return;
        }
        seenAutoIdsRef.current = new Set();
        autoQueueRef.current = [];
        sessionRef.current = info;
        setSession(info);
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
    [windowSeconds, onStarted, onToast],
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

  const toggleAutoClip = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || autoToggleRef.current) return;
    autoToggleRef.current = true;
    const enable = !current.autoClip;
    const optimistic: LiveSessionInfo = { ...current, autoClip: enable };
    sessionRef.current = optimistic;
    setSession((previous) => (previous && previous.id === current.id ? optimistic : previous));
    try {
      const info = await setLiveAuto(current.id, { enabled: enable, windowSeconds });
      if (sessionRef.current?.id === info.id) {
        sessionRef.current = info;
        setSession(info);
        enqueueAutoClips(info);
      }
      onToast(
        enable
          ? 'Auto-clip is on. Clutch cuts clips by itself while you watch.'
          : 'Auto-clip is off.',
      );
    } catch (error) {
      if (sessionRef.current?.id === current.id) {
        sessionRef.current = current;
        setSession((previous) => (previous && previous.id === current.id ? current : previous));
      }
      onToast(
        error instanceof Error && error.message
          ? error.message
          : 'Could not change auto-clip. Try again.',
      );
    } finally {
      autoToggleRef.current = false;
    }
  }, [windowSeconds, enqueueAutoClips, onToast]);

  const stopLive = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || capturingRef.current || stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    autoQueueRef.current = [];
    try {
      await stopLiveStream(current.id);
    } catch {
      // Clearing the local session is still right when the server already stopped it.
    }
    sessionRef.current = null;
    stoppingRef.current = false;
    if (mountedRef.current) {
      setSession(null);
      setStopping(false);
    }
    onToast('Live capture stopped.');
  }, [onToast]);

  const captureLive = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || capturingRef.current) return;
    if (!current.ready) {
      onToast('Still buffering. Wait a few seconds and try again.');
      return;
    }

    capturingRef.current = true;
    setCapturing(true);
    let capturedId: string | undefined;
    try {
      const captured = await captureLiveClip(current.id, windowSeconds);
      capturedId = captured.uploadId;
      const analysis = await analyzeUpload(capturedId, AbortSignal.timeout(180_000));
      const nextSource = clipSourceFromAnalysis(captured, analysis);

      const previousUploadId = currentUploadIdRef.current;
      onCaptured(nextSource, analysis.moments);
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
      capturingRef.current = false;
      if (mountedRef.current) setCapturing(false);
    }
  }, [windowSeconds, onCaptured, onToast]);

  return {
    session,
    starting,
    startError,
    capturing,
    stopping,
    windowSeconds,
    startLive,
    cancelStart,
    stopLive,
    captureLive,
    toggleAutoClip,
    setWindowSeconds,
  };
}
