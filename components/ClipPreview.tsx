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
import { HEADER_SIZE, HEADER_TOP, HEADER_WIDTH, fitHeaderFontSize, headerLines } from '@/lib/header';
import {
  ASPECT_RATIOS,
  backdropBackgroundCss,
  type FrameSettings,
} from '@/lib/frames';
import type { CaptionStyleId, Cue, StreamSource } from '@/lib/types';

interface ClipPreviewProps {
  source: StreamSource;
  cues: Cue[];
  clipStart: number;
  clipEnd: number;
  captionStyle: CaptionStyleId;
  frame: FrameSettings;
  focusX: number;
  captionsOn: boolean;
  header: string;
  absTime: number;
  isPlaying: boolean;
  isMuted: boolean;
  videoReady: boolean;
  videoError: string | null;
  rank: number;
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
  frame,
  focusX,
  captionsOn,
  header,
  absTime,
  isPlaying,
  isMuted,
  videoReady,
  videoError,
  rank,
  videoRef,
  bgVideoRef,
  onLoadedMetadata,
  onVideoError,
  onTogglePlay,
  onToggleMute,
  onScrub,
}: ClipPreviewProps) {
  const isDemo = source.kind === 'demo';
  const { aspectRatio, layout, backdrop: backdropStyle, backdropColor, backdropPattern } = frame;
  const ratioMeta = ASPECT_RATIOS[aspectRatio];
  const showBlurBg = layout === 'fit' && backdropStyle === 'blur';
  const backdropCss =
    layout === 'fit' && backdropStyle !== 'blur'
      ? backdropBackgroundCss(backdropStyle, backdropColor, backdropPattern)
      : undefined;
  const phoneStyle = {
    '--ratio-w': ratioMeta.width,
    '--ratio-h': ratioMeta.height,
    '--ratio-pw': `calc(var(--pw-base) * ${ratioMeta.previewWidthFactor})`,
    '--width-factor': ratioMeta.width / ratioMeta.height,
    '--height-factor': ratioMeta.height / ratioMeta.width,
    '--unit-factor': Math.min(1, (0.5625 * ratioMeta.height) / ratioMeta.width),
    '--caption-bottom': `${ratioMeta.captionBottomPct}%`,
  } as CSSProperties;
  const clipLength = Math.max(0.1, clipEnd - clipStart);
  const relTime = clampNumber(absTime - clipStart, 0, clipLength);
  const progress = (relTime / clipLength) * 100;

  const cue = captionsOn && cues.length > 0 ? activeCue(cues, absTime) : null;
  const visibleCue = cue && cue.end > clipStart + 0.02 && cue.start < clipEnd - 0.02 ? cue : null;
  const cueLines = visibleCue ? splitCueLines(visibleCue.words, captionStyle) : [];
  const headerText = headerLines(header);
  const headerSize = fitHeaderFontSize(headerText, HEADER_WIDTH, HEADER_SIZE, 0.02);
  const maxChars = CAPTION_STYLE_META[captionStyle].oneLineMax;
  const compact = cueLines.some(
    (line) => line.reduce((sum, idx) => sum + (visibleCue?.words[idx]?.length ?? 0) + 1, -1) > maxChars + 1,
  );

  const scrubStyle = { '--fill': `${progress}%` } as CSSProperties;

  return (
    <section className="stage-col" aria-label={`${aspectRatio} clip preview`}>
      <div className="stage-card card">
        <div className="stage-head">
          <div className="stage-head-left">
            <span className="pulse-dot" aria-hidden="true" />
            <span>Preview</span>
            <span className="stage-slash">/</span>
            <span className="stage-sub">Highlight {String(rank).padStart(2, '0')}</span>
          </div>
          <div className="stage-head-right">
            <span className="meta-chip">{aspectRatio}</span>
            <span className="meta-chip meta-chip-dim">
              {ratioMeta.width} × {ratioMeta.height}
            </span>
          </div>
        </div>

        <div className="stage-body">
          <div className="stage-orbit stage-orbit-a" aria-hidden="true" />
          <div className="stage-orbit stage-orbit-b" aria-hidden="true" />

          <div className={`phone${videoError ? ' has-error' : ''}`} style={phoneStyle}>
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
                  {showBlurBg && source.videoUrl && (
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
                  {backdropCss && (
                    <div
                      className="phone-backdrop"
                      style={{ background: backdropCss }}
                      aria-hidden="true"
                    />
                  )}
                  <video
                    key={`fg-${source.videoUrl}`}
                    ref={videoRef}
                    className={`phone-video phone-video-fg${layout === 'fit' ? ' is-contained' : ''}`}
                    src={source.videoUrl || undefined}
                    playsInline
                    preload="auto"
                    poster={isDemo ? DEMO_POSTER : undefined}
                    muted={isMuted}
                    style={{
                      objectPosition:
                        layout === 'crop' ? `${focusX * 100}% 50%` : '50% 50%',
                    }}
                    onLoadedMetadata={onLoadedMetadata}
                    onLoadedData={onLoadedMetadata}
                    onCanPlay={onLoadedMetadata}
                    onError={onVideoError}
                    onClick={onTogglePlay}
                  />

                  <div className="phone-shade phone-shade-top" aria-hidden="true" />
                  <div className="phone-shade phone-shade-bottom" aria-hidden="true" />

                  {headerText.length > 0 && (
                    <div
                      className="phone-header"
                      style={{
                        top: `${HEADER_TOP * 100}%`,
                        fontSize: `calc(var(--unit) * ${headerSize.toFixed(4)})`,
                      }}
                      aria-label={`Title header: ${header}`}
                    >
                      {headerText.map((line, index) => (
                        <span key={index} className="header-line">
                          {line}
                        </span>
                      ))}
                    </div>
                  )}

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
