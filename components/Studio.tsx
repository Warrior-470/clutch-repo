'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { CircleAlert, RotateCcw, Scissors, Upload, X } from 'lucide-react';
import ClipPreview from './ClipPreview';
import ClipSettings from './ClipSettings';
import MomentsList from './MomentsList';
import Timeline, { type TimelineClip } from './Timeline';
import { ExportModal, UploadModal } from './Modals';
import { useClipExport } from '@/lib/client/useClipExport';
import { useStreamImport } from '@/lib/client/useStreamImport';
import { demoMoments, demoSource } from '@/lib/demo';
import { clampNumber, formatClipLength, formatTime } from '@/lib/captions';
import {
  MAX_CLIP_SECONDS,
  MIN_CLIP_SECONDS,
  type CaptionStyleId,
  type ClipRange,
  type ExportRequest,
  type FrameLayout,
  type Moment,
  type StreamSource,
} from '@/lib/types';
import { UPLOAD_ACCEPT } from '@/lib/upload';

const FIRST_MOMENT = demoMoments[0];
const INITIAL_TIME = FIRST_MOMENT.start + Math.min(2.2, (FIRST_MOMENT.end - FIRST_MOMENT.start) * 0.25);

function momentStartTime(range: ClipRange): number {
  return range.start + Math.min(2.2, (range.end - range.start) * 0.25);
}

function setMediaTime(element: HTMLVideoElement | null, time: number): void {
  if (!element || element.readyState < 1) return;
  try {
    element.currentTime = time;
  } catch {
    // Ignore seek races while metadata is loading.
  }
}

function syncMediaTime(element: HTMLVideoElement | null, time: number, tolerance: number): void {
  if (!element || element.readyState < 1) return;
  if (Math.abs(element.currentTime - time) > tolerance) setMediaTime(element, time);
}

function rankBasisFor(source: StreamSource): string {
  if (source.transcript) return 'Picked from emotion, loudness and pacing.';
  return source.evenSplit ? 'Clips split evenly. No usable audio.' : 'Picked from loudness peaks.';
}

export default function Studio() {
  const [source, setSource] = useState<StreamSource>(demoSource);
  const [moments, setMoments] = useState<Moment[]>(demoMoments);
  const [selectedId, setSelectedId] = useState<string>(FIRST_MOMENT.id);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [trims, setTrims] = useState<Record<string, ClipRange>>({});
  const [styleId, setStyleId] = useState<CaptionStyleId>('punch');
  const [layout, setLayout] = useState<FrameLayout>('crop');
  const [focusX, setFocusX] = useState(0.5);
  const [captionsOn, setCaptionsOn] = useState(true);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [absTime, setAbsTime] = useState(INITIAL_TIME);
  const [videoReady, setVideoReady] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const bgVideoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const absTimeRef = useRef(INITIAL_TIME);
  const isPlayingRef = useRef(false);
  const layoutRef = useRef<FrameLayout>('crop');

  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), message });
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4800);
  }, []);

  const applyAnalysis = useCallback((nextSource: StreamSource, nextMoments: Moment[]) => {
    videoRef.current?.pause();
    bgVideoRef.current?.pause();
    setIsPlaying(false);
    const top = nextMoments[0];
    const target = momentStartTime({ start: top.start, end: top.end });
    setSource(nextSource);
    setMoments(nextMoments);
    setSelectedId(top.id);
    setTitles({});
    setTrims({});
    setStyleId('punch');
    setLayout('crop');
    setFocusX(0.5);
    setCaptionsOn(true);
    setNoticeDismissed(false);
    setVideoError(null);
    setVideoReady(false);
    absTimeRef.current = target;
    setAbsTime(target);
  }, []);

  const { uploadState, startUpload, closeUpload, leaveUpload } = useStreamImport({
    currentUploadId: source.uploadId,
    onImported: applyAnalysis,
    onToast: showToast,
  });

  const { exportState, runExport, retryExport, closeExportModal } = useClipExport(showToast);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const modalOpen = uploadState.phase !== 'idle' || exportState.phase !== 'idle';

  useEffect(() => {
    if (!modalOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [modalOpen]);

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

  const syncVideos = useCallback(
    (tolerance: number) => {
      const target = clampNumber(absTimeRef.current, 0, Math.max(0, source.duration - 0.03));
      const video = videoRef.current;
      if (video && video.readyState >= 1) {
        syncMediaTime(video, target, tolerance);
        video.muted = isMuted;
        setVideoReady(true);
      }
      const bg = bgVideoRef.current;
      if (bg && bg.readyState >= 1) {
        syncMediaTime(bg, target, tolerance);
        bg.muted = true;
        if (isPlayingRef.current && layoutRef.current === 'blur' && bg.paused) {
          bg.play().catch(() => {});
        }
      }
    },
    [source.duration, isMuted],
  );

  // Metadata can load before React attaches the video listener. Re-apply the
  // initial clip position a few times after mount so the poster is replaced
  // by the actual frame the captions belong to.
  useEffect(() => {
    let cancelled = false;
    const timers: number[] = [];
    const sync = () => {
      if (!cancelled) syncVideos(0.12);
    };
    const raf = requestAnimationFrame(sync);
    for (const delay of [120, 420, 1000, 2200]) {
      timers.push(window.setTimeout(sync, delay));
    }
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [source.videoUrl, source.duration, syncVideos]);

  const pausePlayback = useCallback(() => {
    videoRef.current?.pause();
    bgVideoRef.current?.pause();
    setIsPlaying(false);
  }, []);

  const commitTime = useCallback(
    (time: number) => {
      const next = Number(clampNumber(time, 0, Math.max(0, source.duration - 0.03)).toFixed(3));
      absTimeRef.current = next;
      setAbsTime(next);
      setMediaTime(videoRef.current, next);
      setMediaTime(bgVideoRef.current, next);
      return next;
    },
    [source.duration],
  );

  const handleVideoReady = useCallback(() => {
    syncVideos(0.04);
  }, [syncVideos]);

  const handleVideoError = useCallback(() => {
    setIsPlaying(false);
    setVideoError(
      'This codec will not play in your browser. Export still works: the clip is rendered on the server.',
    );
  }, []);

  const selectMoment = useCallback(
    (id: string) => {
      if (id === selectedMoment.id) return;
      const next = moments.find((moment) => moment.id === id);
      if (!next) return;
      pausePlayback();
      setSelectedId(id);
      const range = trims[id] ?? { start: next.start, end: next.end };
      commitTime(momentStartTime(range));
    },
    [selectedMoment.id, moments, trims, pausePlayback, commitTime],
  );

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) {
      video.pause();
      bgVideoRef.current?.pause();
      setIsPlaying(false);
      return;
    }
    if (videoError || !videoReady) return;

    let t = absTimeRef.current;
    if (t >= clipEnd - 0.08 || t < clipStart - 0.02) {
      t = commitTime(clipStart);
    }
    if (
      video.ended ||
      video.currentTime >= source.duration - 0.04 ||
      Math.abs(video.currentTime - t) > 0.25
    ) {
      setMediaTime(video, t);
    }
    const bg = bgVideoRef.current;
    if (bg) {
      bg.muted = true;
      if (Math.abs(bg.currentTime - t) > 0.25) setMediaTime(bg, t);
    }
    const playPromise = video.play();
    if (playPromise) {
      playPromise
        .then(() => {
          setIsPlaying(true);
          if (bg && layoutRef.current === 'blur') bg.play().catch(() => {});
        })
        .catch(() => {
          setIsPlaying(false);
          showToast('Playback was blocked. Tap the play button again.');
        });
    }
  }, [clipEnd, clipStart, commitTime, showToast, source.duration, videoError, videoReady]);

  const toggleMute = useCallback(() => {
    setIsMuted((previous) => {
      const next = !previous;
      const video = videoRef.current;
      if (video) video.muted = next;
      return next;
    });
  }, []);

  const handleScrub = useCallback(
    (time: number) => {
      commitTime(clampNumber(time, clipStart, Math.max(clipStart, clipEnd - 0.03)));
    },
    [clipStart, clipEnd, commitTime],
  );

  useEffect(() => {
    if (!isPlaying) return;
    let frame = 0;
    const tick = () => {
      const video = videoRef.current;
      if (!video) return;
      if (video.paused) {
        setIsPlaying(false);
        return;
      }
      let t = video.currentTime;
      if (t >= clipEnd - 0.04) {
        t = clipStart;
        setMediaTime(video, t);
        setMediaTime(bgVideoRef.current, t);
      }
      absTimeRef.current = t;
      setAbsTime(t);
      const bg = bgVideoRef.current;
      if (bg && layout === 'blur') {
        if (bg.paused) {
          bg.muted = true;
          bg.play().catch(() => {});
        } else {
          syncMediaTime(bg, t, 0.3);
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [isPlaying, clipStart, clipEnd, layout]);

  const handleLayoutChange = useCallback((next: FrameLayout) => {
    setLayout(next);
    if (next === 'crop') bgVideoRef.current?.pause();
  }, []);

  const handleStyleChange = useCallback((next: CaptionStyleId) => {
    setStyleId(next);
    setCaptionsOn(true);
  }, []);

  const handleToggleCaptions = useCallback(() => {
    if (!hasCues) return;
    setCaptionsOn((previous) => !previous);
  }, [hasCues]);

  const handleTitleChange = useCallback(
    (value: string) => {
      setTitles((previous) => ({ ...previous, [selectedMoment.id]: value.slice(0, 64) }));
    },
    [selectedMoment.id],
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

  const handleTrimStart = useCallback(
    (value: number) => {
      pausePlayback();
      const minStart = Math.max(selectedMoment.start, clipEnd - MAX_CLIP_SECONDS);
      const maxStart = Math.max(minStart, clipEnd - MIN_CLIP_SECONDS);
      const nextStart = Number(clampNumber(value, minStart, maxStart).toFixed(1));
      setTrims((previous) => ({
        ...previous,
        [selectedMoment.id]: { start: nextStart, end: clipEnd },
      }));
      if (absTimeRef.current < nextStart + 0.03 || absTimeRef.current > clipEnd - 0.03) {
        commitTime(nextStart + Math.min(1.2, (clipEnd - nextStart) * 0.25));
      }
    },
    [selectedMoment.id, selectedMoment.start, clipEnd, pausePlayback, commitTime],
  );

  const handleTrimEnd = useCallback(
    (value: number) => {
      pausePlayback();
      const minEnd = Math.min(selectedMoment.end, clipStart + MIN_CLIP_SECONDS);
      const maxEnd = Math.min(selectedMoment.end, clipStart + MAX_CLIP_SECONDS);
      const nextEnd = Number(clampNumber(value, minEnd, maxEnd).toFixed(1));
      setTrims((previous) => ({
        ...previous,
        [selectedMoment.id]: { start: clipStart, end: nextEnd },
      }));
      if (absTimeRef.current > nextEnd - 0.03) {
        commitTime(clipStart + Math.max(0, nextEnd - clipStart - Math.min(1.2, (nextEnd - clipStart) * 0.25)));
      }
    },
    [selectedMoment.id, selectedMoment.end, clipStart, pausePlayback, commitTime],
  );

  const handleResetTrim = useCallback(() => {
    pausePlayback();
    setTrims((previous) => {
      if (!(selectedMoment.id in previous)) return previous;
      const next = { ...previous };
      delete next[selectedMoment.id];
      return next;
    });
    commitTime(momentStartTime(selectedMoment));
  }, [pausePlayback, selectedMoment, commitTime]);

  const loadDemo = useCallback(() => {
    if (source.kind === 'demo') return;
    leaveUpload();
    applyAnalysis(demoSource, demoMoments);
    showToast('Back on the demo stream.');
  }, [source.kind, leaveUpload, applyAnalysis, showToast]);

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
    void startUpload(file);
  };

  const retryUpload = useCallback(() => {
    closeUpload();
    openFilePicker();
  }, [closeUpload, openFilePicker]);

  const handleExport = useCallback(() => {
    const request: ExportRequest = {
      sourceKind: source.kind,
      uploadId: source.uploadId,
      start: clipStart,
      end: clipEnd,
      layout,
      focusX,
      captions: activeCaptions,
      captionStyle: styleId,
      cues: selectedMoment.cues,
      title: clipTitle.trim() || selectedMoment.title,
      rank: selectedIndex + 1,
      score: selectedMoment.score,
    };
    void runExport(request);
  }, [
    source.kind,
    source.uploadId,
    clipStart,
    clipEnd,
    layout,
    focusX,
    activeCaptions,
    styleId,
    selectedMoment,
    clipTitle,
    selectedIndex,
    runExport,
  ]);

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

  return (
    <div className="app">
      <div className="bg-glow bg-glow-one" aria-hidden="true" />
      <div className="bg-glow bg-glow-two" aria-hidden="true" />

      <header className="topbar">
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
            {source.kind === 'upload' && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={loadDemo}>
                <RotateCcw size={14} aria-hidden="true" /> Demo stream
              </button>
            )}
            <button type="button" className="btn btn-light" onClick={openFilePicker}>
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
              <span>{source.kind === 'demo' ? 'Demo VOD' : 'Uploaded VOD'}</span>
              <span className="eyebrow-sep">·</span>
              <span>{formatTime(source.duration)} stream</span>
              <span className="eyebrow-sep">·</span>
              <span>{statusLabel}</span>
            </div>
            <h1 className="hero-title">
              {source.kind === 'demo' ? 'Ranked grind' : shortTitle}, <em>distilled.</em>
            </h1>
            <p className="hero-sub">
              Clutch finds the moments worth replaying, then frames them for the feed. Nine by sixteen,{' '}
              {exportTail}
            </p>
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

        {source.kind === 'upload' && source.notice && !noticeDismissed && (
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

        <section className="workspace" aria-label="Highlight workspace">
          <MomentsList
            moments={displayMoments}
            selectedId={selectedMoment.id}
            onSelect={selectMoment}
            basis={rankBasisFor(source)}
          />

          <ClipPreview
            source={source}
            cues={selectedMoment.cues}
            clipStart={clipStart}
            clipEnd={clipEnd}
            captionStyle={styleId}
            layout={layout}
            focusX={focusX}
            captionsOn={activeCaptions}
            absTime={absTime}
            isPlaying={isPlaying}
            isMuted={isMuted}
            videoReady={videoReady}
            videoError={videoError}
            rank={selectedIndex + 1}
            score={selectedMoment.score}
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
            title={clipTitle}
            clipStart={clipStart}
            clipEnd={clipEnd}
            duration={source.duration}
            captionStyle={styleId}
            layout={layout}
            focusX={focusX}
            captionsOn={activeCaptions}
            hasCues={hasCues}
            exporting={exportState.phase === 'working'}
            onTitleChange={handleTitleChange}
            onTitleBlur={handleTitleBlur}
            onLayoutChange={handleLayoutChange}
            onFocusChange={setFocusX}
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
          <span>Clutch cuts 9:16 clips at 1080×1920.</span>
          <span>
            {source.transcript
              ? 'The preview is a live draft. Export renders an MP4 with captions burned in.'
              : 'The preview is a live draft. Export renders the final MP4.'}
          </span>
        </footer>
      </main>

      <UploadModal state={uploadState} onClose={closeUpload} onRetry={retryUpload} />
      <ExportModal state={exportState} onClose={closeExportModal} onRetry={retryExport} />

      {toast && (
        <div className="toast" role="status" key={toast.id}>
          <span className="toast-dot" aria-hidden="true" />
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}
