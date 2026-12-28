'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { clampNumber } from '@/lib/captions';
import type { BackdropStyle, FrameLayout, StreamSource } from '@/lib/types';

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

interface UseClipPlaybackOptions {
  source: StreamSource;
  clipStart: number;
  clipEnd: number;
  layout: FrameLayout;
  backdropStyle: BackdropStyle;
  initialTime: number;
  onBlockedPlay: () => void;
}

/**
 * Owns both preview video elements, the clip clock, looping, scrubbing and mute.
 * All exposed callbacks are stable unless the clip bounds or source change.
 */
export function useClipPlayback({
  source,
  clipStart,
  clipEnd,
  layout,
  backdropStyle,
  initialTime,
  onBlockedPlay,
}: UseClipPlaybackOptions) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [absTime, setAbsTime] = useState(initialTime);
  const [videoReady, setVideoReady] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const bgVideoRef = useRef<HTMLVideoElement>(null);
  const absTimeRef = useRef(initialTime);
  const isPlayingRef = useRef(false);
  const showBackground = layout === 'fit' && backdropStyle === 'blur';
  const backgroundRef = useRef(showBackground);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    backgroundRef.current = showBackground;
    if (!showBackground) bgVideoRef.current?.pause();
  }, [showBackground]);

  // Stop the preview player and any result video when the tab is hidden.
  useEffect(() => {
    const pauseAll = () => {
      videoRef.current?.pause();
      bgVideoRef.current?.pause();
      for (const video of document.querySelectorAll('video')) video.pause();
      setIsPlaying(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') pauseAll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', pauseAll);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', pauseAll);
    };
  }, []);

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
        if (isPlayingRef.current && backgroundRef.current && bg.paused) {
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

  const pause = useCallback(() => {
    videoRef.current?.pause();
    bgVideoRef.current?.pause();
    setIsPlaying(false);
  }, []);

  /** Moves the playhead and both video elements to a stream time. */
  const seek = useCallback(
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

  /** Stops playback and prepares the clock for a new source. */
  const reset = useCallback((time: number) => {
    videoRef.current?.pause();
    bgVideoRef.current?.pause();
    setIsPlaying(false);
    setVideoReady(false);
    setVideoError(null);
    const next = Number(Math.max(0, time).toFixed(3));
    absTimeRef.current = next;
    setAbsTime(next);
  }, []);

  const getTime = useCallback(() => absTimeRef.current, []);

  const handleVideoReady = useCallback(() => {
    syncVideos(0.04);
  }, [syncVideos]);

  const handleVideoError = useCallback(() => {
    setIsPlaying(false);
    setVideoError(
      'This codec will not play in your browser. Export still works: the clip is rendered on the server.',
    );
  }, []);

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
      t = seek(clipStart);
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
          if (bg && backgroundRef.current) bg.play().catch(() => {});
        })
        .catch(() => {
          setIsPlaying(false);
          onBlockedPlay();
        });
    }
  }, [clipEnd, clipStart, seek, onBlockedPlay, source.duration, videoError, videoReady]);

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
      seek(clampNumber(time, clipStart, Math.max(clipStart, clipEnd - 0.03)));
    },
    [clipStart, clipEnd, seek],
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
      if (bg && backgroundRef.current) {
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
  }, [isPlaying, clipStart, clipEnd]);

  return {
    videoRef,
    bgVideoRef,
    absTime,
    isPlaying,
    isMuted,
    videoReady,
    videoError,
    reset,
    pause,
    seek,
    getTime,
    togglePlay,
    toggleMute,
    handleScrub,
    handleVideoReady,
    handleVideoError,
  };
}
