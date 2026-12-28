'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { CircleAlert, Link2, Radio, RotateCcw, Scissors, Trash2, Upload, X } from 'lucide-react';
import ClipPreview from './ClipPreview';
import ClipSettings from './ClipSettings';
import { PublishHistory } from './PublishHistory';
import LiveBar from './LiveBar';
import MomentsList from './MomentsList';
import Timeline, { type TimelineClip } from './Timeline';
import TwitchWatch from './TwitchWatch';
import TwitchAccount from './TwitchAccount';
import FollowedChannels from './FollowedChannels';
import {
  DeleteClipModal,
  ExportModal,
  LiveModal,
  UploadModal,
  VodModal,
  type VodDraft,
} from './Modals';
import { useClipExport } from '@/lib/client/useClipExport';
import { useClipPlayback } from '@/lib/client/useClipPlayback';
import { useLiveCapture } from '@/lib/client/useLiveCapture';
import { useStreamImport } from '@/lib/client/useStreamImport';
import {
  clipEditsKeyForUpload,
  DEMO_EDITS_KEY,
  loadClipEdits,
  saveClipEdits,
} from '@/lib/client/clip-edits';
import { demoMoments, demoSource, loadDemoVideoUrl } from '@/lib/demo';
import { clampNumber, formatClipLength, formatTime } from '@/lib/captions';
import { LIVE_AUTO_HISTORY_LIMIT, LIVE_CAPTURE_ENABLED, LIVE_MAX_SESSIONS } from '@/lib/live';
import {
  MAX_CLIP_SECONDS,
  MIN_CLIP_SECONDS,
  type CaptionStyleId,
  type ClipRange,
  type ExportRequest,
  type Moment,
  type StreamSource,
} from '@/lib/types';
import { UPLOAD_ACCEPT } from '@/lib/upload';
import { HEADER_MAX_CHARS, normalizeHeader } from '@/lib/header';
import {
  ASPECT_RATIOS,
  DEFAULT_FRAME_SETTINGS,
  defaultFrameLayout,
  resolveFrameSettings,
  type FrameSettings,
} from '@/lib/frames';
import type { VodRange } from '@/lib/vod';

const FIRST_MOMENT = demoMoments[0];
const INITIAL_TIME = FIRST_MOMENT.start + Math.min(2.2, (FIRST_MOMENT.end - FIRST_MOMENT.start) * 0.25);

interface AutoClipEntry {
  uploadId: string;
  sessionId: string;
  label: string;
  score: number;
  source: StreamSource;
  moments: Moment[];
}

interface SavedClipEntry {
  kind: 'live' | 'upload';
  uploadId: string;
  title: string;
  score: number;
  createdAt: number;
  subtitle: string;
}

interface DeleteTarget {
  uploadId: string;
  title: string;
  kind: 'live' | 'upload';
}

function momentStartTime(range: ClipRange): number {
  return range.start + Math.min(2.2, (range.end - range.start) * 0.25);
}

function editsKeyForSource(source: StreamSource): string | null {
  if (source.uploadId) return clipEditsKeyForUpload(source.uploadId);
  return source.kind === 'demo' ? DEMO_EDITS_KEY : null;
}

function storedTrimFor(trim: ClipRange | undefined, moment: Moment): ClipRange | undefined {
  if (!trim || !Number.isFinite(trim.start) || !Number.isFinite(trim.end)) return undefined;
  const length = trim.end - trim.start;
  if (trim.start < moment.start - 0.05 || trim.end > moment.end + 0.05) return undefined;
  if (length < MIN_CLIP_SECONDS - 0.05 || length > MAX_CLIP_SECONDS + 0.05) return undefined;
  return trim;
}

function rankBasisFor(source: StreamSource): string {
  if (source.transcript) return 'Picked from emotion, loudness and pacing.';
  return source.evenSplit ? 'Clips split evenly. No usable audio.' : 'Picked from loudness peaks.';
}

export default function Studio() {
  const [source, setSource] = useState<StreamSource>(demoSource);
  const [demoVideoUrl, setDemoVideoUrl] = useState('');
  const [moments, setMoments] = useState<Moment[]>(demoMoments);
  const [selectedId, setSelectedId] = useState<string>(FIRST_MOMENT.id);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [headers, setHeaders] = useState<Record<string, string>>({});
  const [trims, setTrims] = useState<Record<string, ClipRange>>({});
  const [styleId, setStyleId] = useState<CaptionStyleId>('punch');
  const [frame, setFrame] = useState<FrameSettings>(DEFAULT_FRAME_SETTINGS);
  const [focusX, setFocusX] = useState(0.5);
  const [captionsOn, setCaptionsOn] = useState(true);
  const [editsReadyKey, setEditsReadyKey] = useState<string | null>(null);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [liveModalOpen, setLiveModalOpen] = useState(false);
  const [vodModalOpen, setVodModalOpen] = useState(false);
  const [vodDraft, setVodDraft] = useState<VodDraft>({ url: '', start: '', length: '' });
  const [autoHistory, setAutoHistory] = useState<AutoClipEntry[]>([]);
  const [pendingDelete, setPendingDelete] = useState<DeleteTarget | null>(null);
  const [deletingClip, setDeletingClip] = useState(false);
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null);

  const pageRef = useRef<HTMLDivElement>(null);
  // Set only while the Studio shows an unedited auto clip from this session.
  // Manual captures, imports, and user edits clear it so auto clips stay in the list.
  const autoReplaceSessionIdRef = useRef<string | null>(null);
  const importButtonRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modalOpenerRef = useRef<HTMLElement | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadDemoVideoUrl()
      .then((url) => {
        if (!cancelled) setDemoVideoUrl(url);
      })
      .catch(() => {
        if (!cancelled) setDemoVideoUrl(demoSource.videoUrl);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const previewSource = useMemo(
    () => (source.kind === 'demo' ? { ...source, videoUrl: demoVideoUrl } : source),
    [source, demoVideoUrl],
  );

  const selectedMoment = useMemo(
    () => moments.find((moment) => moment.id === selectedId) ?? moments[0],
    [moments, selectedId],
  );
  const selectedIndex = Math.max(
    0,
    moments.findIndex((moment) => moment.id === selectedMoment.id),
  );
  const activeTrim = trims[selectedMoment.id];
  const clipStart = activeTrim ? activeTrim.start : selectedMoment.start;
  const clipEnd = activeTrim ? activeTrim.end : selectedMoment.end;
  const clipTitle = titles[selectedMoment.id] ?? selectedMoment.title;
  // The header follows the clip title until the user edits or clears it.
  const headerValue = headers[selectedMoment.id] ?? clipTitle.slice(0, HEADER_MAX_CHARS);
  const clipHeader = normalizeHeader(headerValue);
  const hasCues = selectedMoment.cues.length > 0;
  const activeCaptions = captionsOn && hasCues;

  // Cards and timeline reflect edits and trims; the scoring data stays from the analysis.
  const displayMoments = useMemo(
    () =>
      moments.map((moment) => {
        const trim = trims[moment.id];
        return {
          ...moment,
          title: titles[moment.id]?.trim() || moment.title,
          start: trim ? trim.start : moment.start,
          end: trim ? trim.end : moment.end,
        };
      }),
    [moments, trims, titles],
  );

  const timelineClips: TimelineClip[] = useMemo(
    () =>
      displayMoments.map(({ id, title, start, end }) => ({
        id,
        title,
        start,
        end,
      })),
    [displayMoments],
  );

  const totalClipTime = useMemo(
    () => timelineClips.reduce((sum, clip) => sum + (clip.end - clip.start), 0),
    [timelineClips],
  );
  const topScore = useMemo(
    () => moments.reduce((best, moment) => Math.max(best, moment.score), 0),
    [moments],
  );

  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), message });
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4800);
  }, []);

  const handleBlockedPlay = useCallback(() => {
    showToast('Playback was blocked. Tap the play button again.');
  }, [showToast]);

  const {
    videoRef,
    bgVideoRef,
    absTime,
    isPlaying,
    isMuted,
    videoReady,
    videoError,
    reset: resetPlayback,
    pause: pausePlayback,
    seek: seekPlayback,
    getTime: getPlaybackTime,
    togglePlay,
    toggleMute,
    handleScrub,
    handleVideoReady,
    handleVideoError,
  } = useClipPlayback({
    source: previewSource,
    clipStart,
    clipEnd,
    layout: frame.layout,
    backdropStyle: frame.backdrop,
    initialTime: INITIAL_TIME,
    onBlockedPlay: handleBlockedPlay,
  });

  const applyStoredEdits = useCallback(
    (key: string | null, nextMoments: Moment[], fallbackSelectedId: string): ClipRange => {
      const saved = key ? loadClipEdits(key) : null;
      const selected =
        saved?.selectedId && nextMoments.some((moment) => moment.id === saved.selectedId)
          ? saved.selectedId
          : fallbackSelectedId;
      const selectedNext =
        nextMoments.find((moment) => moment.id === selected) ?? nextMoments[0];
      const trim = storedTrimFor(saved?.trims[selected], selectedNext);
      setSelectedId(selected);
      setTitles(saved?.titles ?? {});
      setHeaders(saved?.headers ?? {});
      setTrims(saved?.trims ?? {});
      setStyleId(saved?.styleId ?? 'punch');
      setFrame(
        saved
          ? {
              aspectRatio: saved.aspectRatio,
              layout: saved.layout,
              backdrop: saved.backdrop,
              backdropColor: saved.backdropColor,
              backdropPattern: saved.backdropPattern,
            }
          : DEFAULT_FRAME_SETTINGS,
      );
      setFocusX(saved?.focusX ?? 0.5);
      setCaptionsOn(saved?.captionsOn ?? true);
      setEditsReadyKey(key);
      return trim ?? { start: selectedNext.start, end: selectedNext.end };
    },
    [],
  );

  const applyAnalysis = useCallback(
    (
      nextSource: StreamSource,
      nextMoments: Moment[],
      sessionId: string | null = null,
      autoReplaceable = false,
    ) => {
      const top = nextMoments[0];
      autoReplaceSessionIdRef.current = autoReplaceable ? sessionId : null;
      setSource(nextSource);
      setMoments(nextMoments);
      setNoticeDismissed(false);
      const targetRange = applyStoredEdits(editsKeyForSource(nextSource), nextMoments, top.id);
      resetPlayback(momentStartTime(targetRange));
    },
    [resetPlayback, applyStoredEdits],
  );

  const editsKey = editsKeyForSource(source);
  const hydratedDemoEditsRef = useRef(false);
  useEffect(() => {
    if (hydratedDemoEditsRef.current) return;
    hydratedDemoEditsRef.current = true;
    if (editsKey !== DEMO_EDITS_KEY) return;
    const saved = loadClipEdits(DEMO_EDITS_KEY);
    if (!saved) {
      setEditsReadyKey(DEMO_EDITS_KEY);
      return;
    }
    const targetRange = applyStoredEdits(DEMO_EDITS_KEY, demoMoments, FIRST_MOMENT.id);
    resetPlayback(momentStartTime(targetRange));
  }, [applyStoredEdits, editsKey, resetPlayback]);

  useEffect(() => {
    if (!editsKey || editsReadyKey !== editsKey) return;
    saveClipEdits(editsKey, {
      titles,
      headers,
      trims,
      styleId,
      ...frame,
      focusX,
      captionsOn,
      selectedId,
    });
  }, [
    editsKey,
    editsReadyKey,
    titles,
    headers,
    trims,
    styleId,
    frame,
    focusX,
    captionsOn,
    selectedId,
  ]);

  const markClipEdited = useCallback(() => {
    autoReplaceSessionIdRef.current = null;
  }, []);

  const {
    uploadState,
    savedUploads,
    startUpload,
    startVodLink,
    closeUpload,
    leaveUpload,
    openSavedUpload,
    deleteUpload,
  } = useStreamImport({
    currentUploadId: source.uploadId,
    onImported: applyAnalysis,
    onToast: showToast,
  });

  const { exportState, runExport, retryExport, closeExportModal } = useClipExport(showToast);

  const handleLiveStarted = useCallback(() => {
    setLiveModalOpen(false);
  }, []);

  const handleAutoCaptured = useCallback(
    (nextSource: StreamSource, nextMoments: Moment[], sessionId: string) => {
      const shouldApply = autoReplaceSessionIdRef.current === sessionId;
      if (shouldApply) applyAnalysis(nextSource, nextMoments, sessionId, true);
      const uploadId = nextSource.uploadId;
      if (!uploadId) return shouldApply;
      const label = nextSource.title.replace(/^Auto clip\s*/i, '').trim() || 'Auto';
      setAutoHistory((previous) => [
        {
          uploadId,
          sessionId,
          label,
          score: nextMoments[0]?.score ?? 0,
          source: nextSource,
          moments: nextMoments,
        },
        ...previous.filter((entry) => entry.uploadId !== uploadId),
      ].slice(0, LIVE_AUTO_HISTORY_LIMIT * LIVE_MAX_SESSIONS));
      return shouldApply;
    },
    [applyAnalysis],
  );

  const loadAutoClip = useCallback(
    (uploadId: string) => {
      const entry = autoHistory.find((item) => item.uploadId === uploadId);
      if (!entry) return;
      applyAnalysis(entry.source, entry.moments, entry.sessionId, true);
    },
    [autoHistory, applyAnalysis],
  );

  const {
    sessions: liveSessions,
    savedClips: savedHostedClips,
    openSavedClip,
    deleteSavedClip,
    starting: liveStarting,
    startError: liveStartError,
    capturingIds: liveCapturingIds,
    stoppingIds: liveStoppingIds,
    windowSeconds: liveWindowSeconds,
    startLive,
    cancelStart,
    stopLive,
    resumeLive,
    captureLive,
    toggleAutoClip,
    setWindowSeconds: setLiveWindowSeconds,
    releaseHostedClip,
  } = useLiveCapture({
    currentUploadId: source.uploadId,
    onCaptured: applyAnalysis,
    onAutoCaptured: handleAutoCaptured,
    onAutoClipRemoved: (uploadId) =>
      setAutoHistory((previous) => previous.filter((entry) => entry.uploadId !== uploadId)),
    onStarted: handleLiveStarted,
    onToast: showToast,
  });

  const autoHistoryIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const current = new Set(autoHistory.map((entry) => entry.uploadId));
    for (const uploadId of autoHistoryIdsRef.current) {
      if (!current.has(uploadId)) releaseHostedClip(uploadId);
    }
    autoHistoryIdsRef.current = current;
  }, [autoHistory, releaseHostedClip]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const modalOpen =
    uploadState.phase !== 'idle' ||
    exportState.phase !== 'idle' ||
    liveModalOpen ||
    vodModalOpen ||
    pendingDelete !== null;

  // While a dialog is open the page behind it is inert. Playback pauses, the
  // body cannot scroll, and focus returns to the control that opened the dialog.
  useEffect(() => {
    if (!modalOpen) return;
    const previousFocus = modalOpenerRef.current ?? importButtonRef.current;
    const page = pageRef.current;
    const wasInert = page?.inert ?? false;
    const previousOverflow = document.body.style.overflow;
    pausePlayback();
    if (page) page.inert = true;
    document.body.style.overflow = 'hidden';
    return () => {
      if (page) page.inert = wasInert;
      document.body.style.overflow = previousOverflow;
      modalOpenerRef.current = null;
      const fallback = importButtonRef.current;
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      else fallback?.focus({ preventScroll: true });
    };
  }, [modalOpen, pausePlayback]);

  const selectMoment = useCallback(
    (id: string) => {
      if (id === selectedMoment.id) return;
      const next = moments.find((moment) => moment.id === id);
      if (!next) return;
      pausePlayback();
      markClipEdited();
      setSelectedId(id);
      const range = trims[id] ?? { start: next.start, end: next.end };
      seekPlayback(momentStartTime(range));
    },
    [selectedMoment.id, moments, trims, pausePlayback, seekPlayback, markClipEdited],
  );

  const updateFrame = useCallback(
    (patch: Partial<FrameSettings>) => {
      const changed = (Object.keys(patch) as Array<keyof FrameSettings>).some(
        (key) => patch[key] !== frame[key],
      );
      if (!changed) return;
      markClipEdited();
      setFrame((current) => {
        const next = { ...current, ...patch };
        if (patch.aspectRatio !== undefined && patch.aspectRatio !== current.aspectRatio) {
          next.layout = defaultFrameLayout(patch.aspectRatio);
        }
        return resolveFrameSettings(next);
      });
    },
    [frame, markClipEdited],
  );

  const handleStyleChange = useCallback(
    (next: CaptionStyleId) => {
      if (next === styleId && captionsOn) return;
      markClipEdited();
      setStyleId(next);
      setCaptionsOn(true);
    },
    [styleId, captionsOn, markClipEdited],
  );

  const handleToggleCaptions = useCallback(() => {
    if (!hasCues) return;
    markClipEdited();
    setCaptionsOn((previous) => !previous);
  }, [hasCues, markClipEdited]);

  const handleFocusChange = useCallback(
    (value: number) => {
      markClipEdited();
      setFocusX(value);
    },
    [markClipEdited],
  );

  const handleTitleChange = useCallback(
    (value: string) => {
      markClipEdited();
      setTitles((previous) => ({ ...previous, [selectedMoment.id]: value.slice(0, 64) }));
    },
    [selectedMoment.id, markClipEdited],
  );

  const handleTitleBlur = useCallback(() => {
    setTitles((previous) => {
      const raw = previous[selectedMoment.id];
      if (raw === undefined) return previous;
      const trimmed = raw.trim();
      if (!trimmed) {
        const next = { ...previous };
        delete next[selectedMoment.id];
        return next;
      }
      return raw === trimmed ? previous : { ...previous, [selectedMoment.id]: trimmed };
    });
  }, [selectedMoment.id]);

  const handleHeaderChange = useCallback(
    (value: string) => {
      markClipEdited();
      setHeaders((previous) => ({
        ...previous,
        [selectedMoment.id]: value.slice(0, HEADER_MAX_CHARS),
      }));
    },
    [selectedMoment.id, markClipEdited],
  );

  const handleHeaderBlur = useCallback(() => {
    setHeaders((previous) => {
      const raw = previous[selectedMoment.id];
      if (raw === undefined) return previous;
      const clean = normalizeHeader(raw);
      return raw === clean ? previous : { ...previous, [selectedMoment.id]: clean };
    });
  }, [selectedMoment.id]);

  const handleTrimStart = useCallback(
    (value: number) => {
      markClipEdited();
      pausePlayback();
      const minStart = Math.max(selectedMoment.start, clipEnd - MAX_CLIP_SECONDS);
      const maxStart = Math.max(minStart, clipEnd - MIN_CLIP_SECONDS);
      const nextStart = Number(clampNumber(value, minStart, maxStart).toFixed(1));
      setTrims((previous) => ({
        ...previous,
        [selectedMoment.id]: { start: nextStart, end: clipEnd },
      }));
      const current = getPlaybackTime();
      if (current < nextStart + 0.03 || current > clipEnd - 0.03) {
        seekPlayback(nextStart + Math.min(1.2, (clipEnd - nextStart) * 0.25));
      }
    },
    [selectedMoment.id, selectedMoment.start, clipEnd, pausePlayback, getPlaybackTime, seekPlayback, markClipEdited],
  );

  const handleTrimEnd = useCallback(
    (value: number) => {
      markClipEdited();
      pausePlayback();
      const minEnd = Math.min(selectedMoment.end, clipStart + MIN_CLIP_SECONDS);
      const maxEnd = Math.min(selectedMoment.end, clipStart + MAX_CLIP_SECONDS);
      const nextEnd = Number(clampNumber(value, minEnd, maxEnd).toFixed(1));
      setTrims((previous) => ({
        ...previous,
        [selectedMoment.id]: { start: clipStart, end: nextEnd },
      }));
      if (getPlaybackTime() > nextEnd - 0.03) {
        seekPlayback(
          clipStart + Math.max(0, nextEnd - clipStart - Math.min(1.2, (nextEnd - clipStart) * 0.25)),
        );
      }
    },
    [
      selectedMoment.id,
      selectedMoment.end,
      clipStart,
      pausePlayback,
      getPlaybackTime,
      seekPlayback,
      markClipEdited,
    ],
  );

  const handleResetTrim = useCallback(() => {
    if (!activeTrim) return;
    markClipEdited();
    pausePlayback();
    setTrims((previous) => {
      const next = { ...previous };
      delete next[selectedMoment.id];
      return next;
    });
    seekPlayback(momentStartTime(selectedMoment));
  }, [activeTrim, pausePlayback, selectedMoment, seekPlayback, markClipEdited]);

  const loadDemo = useCallback(() => {
    if (source.kind === 'demo') return;
    leaveUpload();
    applyAnalysis(demoSource, demoMoments);
    showToast('Back on the demo stream.');
  }, [source.kind, leaveUpload, applyAnalysis, showToast]);

  const requestDeleteClip = useCallback((target: DeleteTarget, opener?: HTMLElement | null) => {
    const active = document.activeElement;
    modalOpenerRef.current =
      opener ??
      (active instanceof HTMLElement && active !== document.body ? active : importButtonRef.current);
    setPendingDelete(target);
  }, []);

  const cancelDeleteClip = useCallback(() => {
    if (deletingClip) return;
    setPendingDelete(null);
  }, [deletingClip]);

  const confirmDeleteClip = useCallback(async () => {
    if (!pendingDelete || deletingClip) return;
    const target = pendingDelete;
    const wasActive = source.uploadId === target.uploadId;
    setDeletingClip(true);
    try {
      const deleted =
        target.kind === 'live'
          ? await deleteSavedClip(target.uploadId)
          : await deleteUpload(target.uploadId);
      if (!deleted) return;
      if (wasActive) loadDemo();
      showToast(
        wasActive
          ? target.kind === 'live'
            ? 'Saved clip deleted. Back on the demo stream.'
            : 'Uploaded clip deleted. Back on the demo stream.'
          : target.kind === 'live'
            ? 'Saved clip deleted.'
            : 'Uploaded clip deleted.',
      );
      setPendingDelete(null);
    } finally {
      setDeletingClip(false);
    }
  }, [pendingDelete, deletingClip, source.uploadId, deleteSavedClip, deleteUpload, loadDemo, showToast]);

  const openFilePicker = useCallback(() => {
    const input = fileInputRef.current;
    if (!input) return;
    input.value = '';
    input.click();
  }, []);

  const handleFilePicked = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    modalOpenerRef.current = importButtonRef.current;
    void startUpload(file);
  };

  const openLiveModal = useCallback(() => {
    if (!LIVE_CAPTURE_ENABLED) return;
    const active = document.activeElement;
    modalOpenerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : importButtonRef.current;
    setLiveModalOpen(true);
  }, []);

  const closeLiveModal = useCallback(() => {
    cancelStart();
    setLiveModalOpen(false);
  }, [cancelStart]);

  const openVodModal = useCallback(() => {
    const active = document.activeElement;
    modalOpenerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : importButtonRef.current;
    setVodDraft({ url: '', start: '', length: '' });
    setVodModalOpen(true);
  }, []);

  const closeVodModal = useCallback(() => {
    setVodModalOpen(false);
  }, []);

  const handleCheckVod = useCallback(
    (url: string, range: VodRange | null, draft: VodDraft) => {
      setVodDraft(draft);
      setVodModalOpen(false);
      void startVodLink(url, range);
    },
    [startVodLink],
  );

  const handleStartLive = useCallback(
    (request: { kind: 'twitch' | 'url'; value: string; autoClip: boolean }) => {
      void startLive(request);
    },
    [startLive],
  );

  const retryUpload = useCallback(() => {
    const wasVod = Boolean(uploadState.vod);
    closeUpload();
    if (wasVod) {
      modalOpenerRef.current = importButtonRef.current;
      setVodModalOpen(true);
      return;
    }
    openFilePicker();
  }, [closeUpload, openFilePicker, uploadState.vod]);

  const handleExport = useCallback(() => {
    const active = document.activeElement;
    modalOpenerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : importButtonRef.current;
    const request: ExportRequest = {
      sourceKind: source.kind,
      uploadId: source.uploadId,
      start: clipStart,
      end: clipEnd,
      ...frame,
      focusX,
      captions: activeCaptions,
      captionStyle: styleId,
      cues: selectedMoment.cues,
      title: clipTitle.trim() || selectedMoment.title,
      header: clipHeader,
      videoUrl: source.kind === 'demo' ? previewSource.videoUrl || source.videoUrl : source.videoUrl,
      rank: selectedIndex + 1,
    };
    void runExport(request);
  }, [
    source.kind,
    source.uploadId,
    source.videoUrl,
    previewSource.videoUrl,
    clipStart,
    clipEnd,
    frame,
    focusX,
    activeCaptions,
    styleId,
    selectedMoment,
    clipTitle,
    clipHeader,
    selectedIndex,
    runExport,
  ]);

  const savedEntries = useMemo<SavedClipEntry[]>(() => {
    const activeSessionIds = new Set(liveSessions.map((session) => session.id));
    const shownAutoIds = new Set(autoHistory.map((entry) => entry.uploadId));
    const liveEntries: SavedClipEntry[] = savedHostedClips
      .filter(
        (clip) =>
          clip.manual ||
          !(activeSessionIds.has(clip.sessionId) && shownAutoIds.has(clip.uploadId)),
      )
      .map((clip) => ({
        kind: 'live',
        uploadId: clip.uploadId,
        title: clip.title,
        score: clip.score,
        createdAt: clip.createdAt,
        subtitle: clip.sessionTitle,
      }));
    const uploadEntries: SavedClipEntry[] = savedUploads.map((upload) => ({
      kind: 'upload',
      uploadId: upload.uploadId,
      title: upload.title,
      score: upload.score,
      createdAt: upload.createdAt,
      subtitle: '',
    }));
    return [...uploadEntries, ...liveEntries].sort((a, b) => b.createdAt - a.createdAt);
  }, [savedHostedClips, savedUploads, liveSessions, autoHistory]);

  const noticeVisible = source.kind === 'upload' && Boolean(source.notice) && !noticeDismissed;
  const cleanTitle = source.title.replace(/\s+/g, ' ').trim() || 'Your stream';
  const shortTitle =
    source.kind === 'demo'
      ? 'Ranked grind'
      : cleanTitle.length > 34
        ? `${cleanTitle.slice(0, 33).trimEnd()}…`
        : cleanTitle;
  const statusLabel =
    source.kind === 'demo'
      ? 'Sample highlights'
      : source.evenSplit
        ? 'Even split'
        : source.transcript
          ? 'Speech transcribed'
          : 'Loudness ranked';
  const exportTail = activeCaptions ? 'captions baked in, ready to post.' : 'ready to post.';
  const ratioMeta = ASPECT_RATIOS[frame.aspectRatio];

  return (
    <div className="app" data-clutch-build={process.env.NEXT_PUBLIC_CLUTCH_BUILD ?? 'dev'}>
      <div className="bg-glow bg-glow-one" aria-hidden="true" />
      <div className="bg-glow bg-glow-two" aria-hidden="true" />

      <div className="app-page" ref={pageRef}>
        <header className={`topbar${source.kind === 'upload' ? ' has-upload' : ''}`}>
          <div className="topbar-inner">
            <a
              className="brand"
              href="#"
              aria-label="Clutch home"
              onClick={(event) => {
                event.preventDefault();
                loadDemo();
              }}
            >
              <span className="brand-mark" aria-hidden="true">
                <Scissors size={15} strokeWidth={2.8} />
              </span>
              <span className="brand-word">
                clutch<span>.</span>
              </span>
              <span className="brand-tag">Highlight studio</span>
            </a>

            <div className="topbar-right">
              <TwitchAccount />
              <FollowedChannels />
              {source.kind === 'upload' && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={loadDemo}>
                  <RotateCcw size={14} aria-hidden="true" /> Demo stream
                </button>
              )}
              {LIVE_CAPTURE_ENABLED && (
                <button
                  type="button"
                  className="btn btn-ghost live-open-btn"
                  onClick={openLiveModal}
                  disabled={liveSessions.length >= LIVE_MAX_SESSIONS}
                  aria-label={liveSessions.length > 0 ? 'Add live stream' : 'Go live'}
                  title={
                    liveSessions.length >= LIVE_MAX_SESSIONS
                      ? 'Stop a live stream before adding another.'
                      : undefined
                  }
                >
                  <Radio size={16} aria-hidden="true" />
                  <span className="live-open-label">
                    {liveSessions.length > 0 ? 'Add stream' : 'Go live'}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={openVodModal}
                aria-label="Check a VOD link"
              >
                <Link2 size={16} aria-hidden="true" />
                <span>VOD link</span>
              </button>
              <button
                ref={importButtonRef}
                type="button"
                className="btn btn-light"
                onClick={openFilePicker}
              >
                <Upload size={16} aria-hidden="true" /> Import stream
              </button>
              <input
                ref={fileInputRef}
                className="visually-hidden"
                type="file"
                accept={UPLOAD_ACCEPT}
                onChange={handleFilePicked}
                aria-label="Choose a stream video to import"
                tabIndex={-1}
              />
            </div>
          </div>
        </header>

        <main className="shell">
          <section className="hero">
            <div className="hero-copy">
              <div className="eyebrow">
                <span className="eyebrow-dot" aria-hidden="true" />
                <span>
                  {source.kind === 'demo' ? 'Demo VOD' : source.live ? 'Live capture' : 'Uploaded VOD'}
                </span>
                <span className="eyebrow-sep">·</span>
                <span>{formatTime(source.duration)} stream</span>
                <span className="eyebrow-sep">·</span>
                <span>{statusLabel}</span>
              </div>
              <h1 className="hero-title">
                {source.kind === 'demo' ? 'Ranked grind' : shortTitle}, <em>distilled.</em>
              </h1>
              <p className="hero-sub">
                Clutch finds the moments worth replaying, then frames them for the feed.{' '}
                {frame.aspectRatio}, {exportTail}
              </p>
              <div className="publish-history-launch">
                <PublishHistory />
              </div>
            </div>

            <div className="hero-stats" aria-label="Stream summary">
              <div className="stat">
                <span className="stat-label">Moments found</span>
                <span className="stat-value">{moments.length}</span>
              </div>
              <div className="stat">
                <span className="stat-label">Clip time</span>
                <span className="stat-value">{formatClipLength(totalClipTime)}</span>
              </div>
              <div className="stat">
                <span className="stat-label">Top score</span>
                <span className="stat-value">
                  {topScore}
                  <small>/100</small>
                </span>
              </div>
            </div>
          </section>

          {liveSessions.map((liveSession) => (
            <LiveBar
              key={liveSession.id}
              session={liveSession}
              windowSeconds={liveSession.windowSeconds ?? liveWindowSeconds}
              capturing={liveCapturingIds.has(liveSession.id)}
              stopping={liveStoppingIds.has(liveSession.id)}
              autoClips={autoHistory
                .filter((entry) => entry.sessionId === liveSession.id)
                .map(({ uploadId, label, score }) => ({ uploadId, label, score }))}
              activeUploadId={source.uploadId}
              onWindowChange={(seconds) => setLiveWindowSeconds(seconds, liveSession.id)}
              onCapture={() => void captureLive(liveSession.id)}
              onStop={() => void stopLive(liveSession.id)}
              onResume={() => resumeLive(liveSession.id)}
              onToggleAuto={() => void toggleAutoClip(liveSession.id)}
              onSelectAutoClip={loadAutoClip}
            />
          ))}

          {liveSessions.map((liveSession) =>
            liveSession.source === 'twitch' &&
            liveSession.twitchChannel &&
            !liveSession.paused &&
            !liveSession.idle ? (
              <TwitchWatch
                key={liveSession.id}
                channel={liveSession.twitchChannel}
                streamTitle={liveSession.streamTitle}
              />
            ) : null,
          )}

          {savedEntries.length > 0 && (
            <section className="saved-clips card" aria-label="Saved clips">
              <div className="saved-clips-head">
                <span className="field-label">Saved clips</span>
                <span className="saved-clips-copy">
                  Saved in this browser. Open one to edit or export it. Delete asks before it removes a clip.
                </span>
              </div>
              <div className="live-auto-clip-list">
                {savedEntries.map((entry) => {
                  const active = source.uploadId === entry.uploadId;
                  return (
                    <div
                      key={`${entry.kind}-${entry.uploadId}`}
                      className={`saved-clip-item${active ? ' is-active' : ''}`}
                    >
                      <button
                        type="button"
                        className={`auto-clip-chip${active ? ' is-active' : ''}`}
                        onClick={() =>
                          void (entry.kind === 'upload'
                            ? openSavedUpload(entry.uploadId)
                            : openSavedClip(entry.uploadId))
                        }
                        aria-pressed={active}
                        title={
                          entry.kind === 'upload'
                            ? `Open uploaded stream ${entry.title}`
                            : `Open ${entry.title}${entry.subtitle ? ` from ${entry.subtitle}` : ''}`
                        }
                      >
                        <span className="visually-hidden">
                          {entry.kind === 'upload' ? 'Uploaded stream: ' : 'Live clip: '}
                        </span>
                        <span>{entry.title}</span>
                        <i>{entry.score}</i>
                      </button>
                      <button
                        type="button"
                        className="saved-clip-delete"
                        onClick={(event) =>
                          requestDeleteClip(
                            {
                              uploadId: entry.uploadId,
                              title: entry.title,
                              kind: entry.kind,
                            },
                            event.currentTarget,
                          )
                        }
                        aria-label={`Delete ${entry.title}`}
                        title={`Delete ${entry.title} from this browser`}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {noticeVisible && (
            <div className="notice" role="status">
              <CircleAlert size={17} aria-hidden="true" />
              <p>
                <strong>Heads up.</strong> {source.notice}
              </p>
              <button
                type="button"
                className="notice-close"
                onClick={() => setNoticeDismissed(true)}
                aria-label="Dismiss notice"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          )}

          <section
            className={`workspace${noticeVisible ? ' has-notice' : ''}${liveSessions.length > 0 ? ' has-live' : ''}`}
            aria-label="Highlight workspace"
          >
            <MomentsList
              moments={displayMoments}
              selectedId={selectedMoment.id}
              onSelect={selectMoment}
              basis={rankBasisFor(source)}
            />

            <ClipPreview
              source={previewSource}
              cues={selectedMoment.cues}
              clipStart={clipStart}
              clipEnd={clipEnd}
              captionStyle={styleId}
              frame={frame}
              focusX={focusX}
              captionsOn={activeCaptions}
              header={clipHeader}
              absTime={absTime}
              isPlaying={isPlaying}
              isMuted={isMuted}
              videoReady={videoReady}
              videoError={videoError}
              rank={selectedIndex + 1}
              videoRef={videoRef}
              bgVideoRef={bgVideoRef}
              onLoadedMetadata={handleVideoReady}
              onVideoError={handleVideoError}
              onTogglePlay={togglePlay}
              onToggleMute={toggleMute}
              onScrub={handleScrub}
            />

            <ClipSettings
              moment={selectedMoment}
              recommendedTitles={selectedMoment.recommendedTitles ?? [selectedMoment.title]}
              recommendedHeaders={selectedMoment.recommendedHeaders ?? []}
              title={clipTitle}
              header={headerValue}
              clipStart={clipStart}
              clipEnd={clipEnd}
              duration={source.duration}
              captionStyle={styleId}
              frame={frame}
              focusX={focusX}
              captionsOn={activeCaptions}
              hasCues={hasCues}
              exporting={exportState.phase === 'working'}
              onTitleChange={handleTitleChange}
              onTitleBlur={handleTitleBlur}
              onHeaderChange={handleHeaderChange}
              onHeaderBlur={handleHeaderBlur}
              onFrameChange={updateFrame}
              onFocusChange={handleFocusChange}
              onStyleChange={handleStyleChange}
              onToggleCaptions={handleToggleCaptions}
              onTrimStart={handleTrimStart}
              onTrimEnd={handleTrimEnd}
              onResetTrim={handleResetTrim}
              onExport={handleExport}
            />
          </section>

          <Timeline
            clips={timelineClips}
            selectedId={selectedMoment.id}
            source={source}
            absTime={absTime}
            onSelect={selectMoment}
          />

          <footer className="page-foot">
            <span>
              Clutch cuts {frame.aspectRatio} clips at {ratioMeta.width}×{ratioMeta.height}.
            </span>
            <span>
              {source.transcript
                ? 'The preview is a live draft. Export renders an MP4 with captions burned in.'
                : 'The preview is a live draft. Export renders the final MP4.'}
            </span>
          </footer>
        </main>
      </div>

      <UploadModal state={uploadState} onClose={closeUpload} onRetry={retryUpload} />
      <VodModal
        open={vodModalOpen}
        initialDraft={vodDraft}
        onCheck={handleCheckVod}
        onClose={closeVodModal}
      />
      <ExportModal state={exportState} onClose={closeExportModal} onRetry={retryExport} />
      <LiveModal
        open={LIVE_CAPTURE_ENABLED && liveModalOpen}
        connecting={liveStarting}
        error={liveStartError}
        windowSeconds={liveWindowSeconds}
        onWindowChange={setLiveWindowSeconds}
        onStart={handleStartLive}
        onClose={closeLiveModal}
      />
      <DeleteClipModal
        open={pendingDelete !== null}
        title={pendingDelete?.title ?? ''}
        kind={pendingDelete?.kind ?? 'live'}
        deleting={deletingClip}
        onCancel={cancelDeleteClip}
        onConfirm={() => void confirmDeleteClip()}
      />

      {toast && (
        <div className="toast" role="status" key={toast.id}>
          <span className="toast-dot" aria-hidden="true" />
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}
