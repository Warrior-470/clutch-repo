'use client';

import type { CSSProperties } from 'react';
import { CircleAlert, LoaderCircle, Radio, Scissors, Sparkles, Square } from 'lucide-react';
import { formatTime } from '@/lib/captions';
import {
  formatLiveWindow,
  LIVE_MIN_CAPTURE_SECONDS,
  LIVE_WINDOW_OPTIONS,
} from '@/lib/live';
import type { LiveSessionInfo } from '@/lib/types';

export interface AutoClipChip {
  uploadId: string;
  label: string;
  score: number;
}

interface LiveBarProps {
  session: LiveSessionInfo;
  windowSeconds: number;
  capturing: boolean;
  stopping: boolean;
  autoClips: AutoClipChip[];
  activeUploadId?: string;
  onWindowChange: (seconds: number) => void;
  onCapture: () => void;
  onStop: () => void;
  onToggleAuto: () => void;
  onSelectAutoClip: (uploadId: string) => void;
}

function statusCopy(session: LiveSessionInfo): string {
  if (session.status === 'error') {
    return session.error || 'The live stream stopped.';
  }
  if (session.status === 'ended') {
    return session.ready
      ? 'Stream ended. You can still capture the buffered moment.'
      : 'Stream ended before enough video was buffered.';
  }
  if (session.status === 'connecting') {
    return session.reconnecting
      ? 'Connection dropped. Reconnecting to Twitch…'
      : 'Connecting to the live stream…';
  }
  if (!session.ready) {
    return `Buffering ${formatTime(session.bufferedSeconds)} of ${LIVE_MIN_CAPTURE_SECONDS}s…`;
  }
  return `Ready · ${formatTime(session.bufferedSeconds)} buffered${session.autoClip ? ' · Auto-clip on' : ''}${session.autoCutting ? ' · Cutting auto clip…' : ''}`;
}

export default function LiveBar({
  session,
  windowSeconds,
  capturing,
  stopping,
  autoClips,
  activeUploadId,
  onWindowChange,
  onCapture,
  onStop,
  onToggleAuto,
  onSelectAutoClip,
}: LiveBarProps) {
  const ended = session.status === 'ended';
  const failed = session.status === 'error';
  const statusLabel = failed
    ? 'Offline'
    : ended
      ? 'Stream ended'
      : session.status === 'connecting'
        ? session.reconnecting
          ? 'Reconnecting'
          : 'Connecting'
        : 'Live';
  const buffered = Math.max(0, Math.round(session.bufferedSeconds));
  const captureSeconds = Math.min(windowSeconds, Math.max(1, buffered));
  const autoCutting = Boolean(session.autoCutting);
  const canCapture = session.ready && !capturing && !stopping && !failed && !autoCutting;
  const progress = Math.min(
    100,
    Math.max(0, (session.bufferedSeconds / Math.max(1, windowSeconds)) * 100),
  );
  const progressStyle = { width: `${progress}%` } as CSSProperties;
  const autoOn = Boolean(session.autoClip);

  return (
    <section
      className={`live-bar card${ended ? ' is-ended' : ''}${failed ? ' is-error' : ''}`}
      aria-label={`Live capture for ${session.title}`}
    >
      <div className="live-bar-status">
        <div className="live-bar-top">
          <span className="live-state">
            <i aria-hidden="true" />
            {statusLabel}
          </span>
          <span className="live-bar-title">{session.title}</span>
        </div>
        <div className="live-bar-copy">
          {failed && <CircleAlert size={13} aria-hidden="true" />}
          <span>{statusCopy(session)}</span>
        </div>
        <div className="live-buffer-track" aria-hidden="true">
          <span style={progressStyle} />
        </div>
      </div>

      <div className="live-bar-window">
        <span className="field-label">Capture last</span>
        <div
          className="segmented live-window"
          role="group"
          aria-label={`Live capture window for ${session.title}`}
        >
          {LIVE_WINDOW_OPTIONS.map((seconds) => (
            <button
              key={seconds}
              type="button"
              className={`segment${windowSeconds === seconds ? ' is-active' : ''}`}
              aria-pressed={windowSeconds === seconds}
              disabled={capturing || stopping}
              onClick={() => onWindowChange(seconds)}
            >
              {formatLiveWindow(seconds)}
            </button>
          ))}
        </div>
      </div>

      <div className="live-bar-actions">
        <button
          type="button"
          className={`btn btn-ghost live-auto-btn${autoOn || autoCutting ? ' is-active' : ''}`}
          onClick={onToggleAuto}
          disabled={capturing || stopping || failed}
          aria-pressed={autoOn}
          aria-busy={autoCutting || undefined}
          title="Let Clutch cut clips while the stream runs"
        >
          {autoCutting ? (
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
          ) : (
            <Sparkles size={15} aria-hidden="true" />
          )}
          <span>Auto-clip</span>
          <i className="live-auto-dot" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="btn btn-primary live-capture-btn"
          onClick={onCapture}
          disabled={!canCapture}
        >
          {autoCutting || capturing ? (
            <LoaderCircle size={16} className="spin" aria-hidden="true" />
          ) : (
            <Scissors size={16} aria-hidden="true" />
          )}
          <span>
            {autoCutting
              ? 'Auto-clipping…'
              : capturing
                ? `Capturing last ${formatLiveWindow(captureSeconds)}…`
                : `Capture last ${formatLiveWindow(captureSeconds)}`}
          </span>
        </button>
        <button
          type="button"
          className="btn btn-ghost live-stop-btn"
          onClick={onStop}
          disabled={capturing || stopping}
        >
          {stopping ? (
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
          ) : (
            <Square size={14} fill="currentColor" strokeWidth={0} aria-hidden="true" />
          )}
          <span>Stop live</span>
        </button>
      </div>

      {autoClips.length > 0 && (
        <div className="live-auto-clips">
          <span className="field-label">Auto clips</span>
          <div className="live-auto-clip-list">
            {autoClips.map((clip) => (
              <button
                key={clip.uploadId}
                type="button"
                className={`auto-clip-chip${activeUploadId === clip.uploadId ? ' is-active' : ''}`}
                onClick={() => onSelectAutoClip(clip.uploadId)}
                aria-pressed={activeUploadId === clip.uploadId}
                title={`Open auto clip ${clip.label}`}
              >
                <span>Auto {clip.label}</span>
                <i>{clip.score}</i>
              </button>
            ))}
          </div>
        </div>
      )}
      <Radio className="live-bar-mark" size={18} aria-hidden="true" />
    </section>
  );
}
