'use client';

import { Fragment, type CSSProperties, type RefObject } from 'react';
import { LoaderCircle, Pause, Play, Scissors, Volume2, VolumeX } from 'lucide-react';
import {
  CAPTION_STYLE_META,
  activeCue,
  clampNumber,
  formatTime,
  splitCueLines,
} from '@/lib/captions';
import { DEMO_POSTER } from '@/lib/demo';
import type { CaptionStyleId, Cue, FrameLayout, StreamSource } from '@/lib/types';

interface ClipPreviewProps {
  source: StreamSource;
  cues: Cue[];
  clipStart: number;
  clipEnd: number;
  captionStyle: CaptionStyleId;
  header: string;
  layout: FrameLayout;
  focusX: number;
  captionsOn: boolean;
  absTime: number;
  isPlaying: boolean;
  isMuted: boolean;
  videoReady: boolean;
  videoError: string | null;
  rank: number;
  score: number;
  videoRef: RefObject<HTMLVideoElement | null>;
  bgVideoRef: RefObject<HTMLVideoElement | null>;
  onLoadedMetadata: () => void;
  onVideoError: () => void;
  onTogglePlay: () => void;
  onToggleMute: () => void;
  onScrub: (absTime: number) => void;
}

export default function ClipPreview({
  source,
  cues,
  clipStart,
  clipEnd,
  captionStyle,
  header,
  layout,
  focusX,
  captionsOn,
  absTime,
  isPlaying,
  isMuted,
  videoReady,
  videoError,
  rank,
  score,
  videoRef,
  bgVideoRef,
  onLoadedMetadata,
  onVideoError,
  onTogglePlay,
  onToggleMute,
  onScrub,
}: ClipPreviewProps) {
  const isDemo = source.kind === 'demo';
  const clipLength = Math.max(0.1, clipEnd - clipStart);
  const relTime = clampNumber(absTime - clipStart, 0, clipLength);
  const progress = (relTime / clipLength) * 100;

  const cue = captionsOn && cues.length > 0 ? activeCue(cues, absTime) : null;
  const visibleCue = cue && cue.end > clipStart + 0.02 && cue.start < clipEnd - 0.02 ? cue : null;
  const cueLines = visibleCue ? splitCueLines(visibleCue.words, captionStyle) : [];
  const maxChars = CAPTION_STYLE_META[captionStyle].oneLineMax;
  const compact = cueLines.some(
    (line) => line.reduce((sum, idx) => sum + (visibleCue?.words[idx]?.length ?? 0) + 1, -1) > maxChars + 1,
  );

  const scrubStyle = { '--fill': `${progress}%` } as CSSProperties;
  const headerParts = header.split(' / ');
  const headerBrand = headerParts[0] || 'CLUTCH';
  const headerLabel = headerParts.slice(1).join(' / ');

  return (
    <section className="stage-col" aria-label="Vertical clip preview">
      <div className="stage-card card">
        <div className="stage-head">
          <div className="stage-head-left">
            <span className="pulse-dot" aria-hidden="true" />
            <span>Preview</span>
            <span className="stage-slash">/</span>
            <span className="stage-sub">Highlight {String(rank).padStart(2, '0')}</span>
          </div>
          <div className="stage-head-right">
            <span className="meta-chip">9:16</span>
            <span className="meta-chip meta-chip-dim">1080 × 1920</span>
          </div>
        </div>

        <div className={`stage-body layout-${layout}`}>
          <div className="stage-orbit stage-orbit-a" aria-hidden="true" />
          <div className="stage-orbit stage-orbit-b" aria-hidden="true" />

          <div className={`phone${videoError ? ' has-error' : ''}`}>
            <div className="phone-screen">
              {videoError ? (
                <div className="phone-error">
                  <span className="phone-error-icon">
                    <Scissors size={20} aria-hidden="true" />
                  </span>
                  <strong>Preview unavailable</strong>
                  <span>{videoError}</span>
                </div>
              ) : (
                <>
                  {layout === 'blur' && source.videoUrl && (
                    <video
                      key={`bg-${source.videoUrl}`}
                      ref={bgVideoRef}
                      className="phone-video phone-video-bg"
                      src={source.videoUrl}
                      muted
                      playsInline
                      preload="auto"
                      poster={isDemo ? DEMO_POSTER : undefined}
                      onLoadedMetadata={onLoadedMetadata}
                      onLoadedData={onLoadedMetadata}
                      tabIndex={-1}
                      aria-hidden="true"
                    />
                  )}
                  <video
                    key={`fg-${source.videoUrl}`}
                    ref={videoRef}
                    className={`phone-video phone-video-fg${layout === 'blur' ? ' is-contained' : ''}`}
                    src={source.videoUrl || undefined}
                    playsInline
                    preload="auto"
                    poster={isDemo ? DEMO_POSTER : undefined}
                    muted={isMuted}
                    style={{ objectPosition: `${focusX * 100}% 50%` }}
                    onLoadedMetadata={onLoadedMetadata}
                    onLoadedData={onLoadedMetadata}
                    onCanPlay={onLoadedMetadata}
                    onError={onVideoError}
                    onClick={onTogglePlay}
                  />

                  <div className="phone-shade phone-shade-top" aria-hidden="true" />
                  <div className="phone-shade phone-shade-bottom" aria-hidden="true" />

                  <div className="phone-top">
                    <span className="clip-brand">
                      <Scissors size={11} strokeWidth={3} aria-hidden="true" />
                      <span>{headerBrand}</span>
                      {headerLabel ? (
                        <>
                          <i>/</i>
                          <span>{headerLabel}</span>
                        </>
                      ) : null}
                    </span>
                    <span className="clip-score">
                      <i aria-hidden="true" />
                      SCORE {score}
                    </span>
                  </div>

                  {visibleCue && cueLines.length > 0 && (
                    <div
                      className={`phone-captions style-${captionStyle}${compact ? ' is-compact' : ''}`}
                      aria-label={`Caption: ${visibleCue.words.join(' ')}`}
                    >
                      {cueLines.map((line, lineIndex) => (
                        <Fragment key={lineIndex}>
                          {lineIndex > 0 ? ' ' : null}
                          <span className="cap-line">
                            {line.map((wordIndex, i) => (
                              <Fragment key={wordIndex}>
                                {i > 0 ? ' ' : null}
                                <span className={wordIndex === visibleCue.accent ? 'cap-word is-accent' : 'cap-word'}>
                                  {visibleCue.words[wordIndex]}
                                </span>
                              </Fragment>
                            ))}
                          </span>
                        </Fragment>
                      ))}
                    </div>
                  )}

                  {!videoReady && (
                    <div className="phone-buffering" aria-label="Loading preview">
                      <LoaderCircle size={24} className="spin" aria-hidden="true" />
                    </div>
                  )}

                  {videoReady && !isPlaying && (
                    <button type="button" className="phone-play" onClick={onTogglePlay} aria-label="Play clip">
                      <Play size={21} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        <div className="player-bar">
          <button
            type="button"
            className="play-btn"
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause clip' : 'Play clip'}
            disabled={Boolean(videoError)}
          >
            {isPlaying ? (
              <Pause size={16} fill="currentColor" strokeWidth={0} aria-hidden="true" />
            ) : (
              <Play size={16} fill="currentColor" strokeWidth={0} aria-hidden="true" />
            )}
          </button>
          <span className="player-time">{formatTime(relTime)}</span>
          <input
            className="player-scrub"
            type="range"
            min={0}
            max={clipLength}
            step={0.01}
            value={relTime}
            style={scrubStyle}
            onChange={(event) => onScrub(clipStart + Number(event.target.value))}
            aria-label="Seek inside this clip"
            disabled={Boolean(videoError)}
          />
          <span className="player-time player-time-dim">{formatTime(clipLength)}</span>
          <button
            type="button"
            className="icon-btn"
            onClick={onToggleMute}
            aria-label={isMuted ? 'Unmute preview' : 'Mute preview'}
            disabled={Boolean(videoError)}
          >
            {isMuted ? <VolumeX size={17} aria-hidden="true" /> : <Volume2 size={17} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </section>
  );
}
