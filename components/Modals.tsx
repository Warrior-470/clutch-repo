'use client';

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Check, CircleAlert, Download, Film, Link2, LoaderCircle, Radio, Search, Trash2, Upload, X } from 'lucide-react';
import { formatBytes, formatSeconds, formatTime } from '@/lib/captions';
import { formatLiveWindow, LIVE_BUFFER_ENABLED, LIVE_WINDOW_OPTIONS } from '@/lib/live';
import {
  MAX_BROWSER_UPLOAD_MB,
  UPLOAD_FORMAT_ERROR,
  UPLOAD_LIMIT_HINT,
} from '@/lib/upload';
import {
  VOD_HOSTED_LIMIT_HINT,
  VOD_LINK_HELP,
  VOD_RANGE_HELP,
  VOD_SERVER_LIMIT_HINT,
} from '@/lib/vod-copy';
import { normalizeVodRange, type VodRange } from '@/lib/vod';
import { ASPECT_RATIOS, DEFAULT_ASPECT_RATIO } from '@/lib/frames';
import type { ExportUiState, UploadUiState } from '@/lib/client/ui-state';
import { PublishPanel } from './PublishPanel';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])';

function useElapsed(active: boolean): number {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!active) {
      setElapsed(0);
      return;
    }
    const started = Date.now();
    setElapsed(0);
    const timer = window.setInterval(() => {
      setElapsed((Date.now() - started) / 1000);
    }, 400);
    return () => window.clearInterval(timer);
  }, [active]);
  return elapsed;
}

interface ModalShellProps {
  labelledBy: string;
  role?: 'dialog' | 'alertdialog';
  className: string;
  /** Omit to keep Escape and backdrop clicks disabled while work is in progress. */
  onClose?: () => void;
  closeOnBackdrop?: boolean;
  focusKey?: string;
  children: ReactNode;
}

/**
 * Shared dialog shell: moves focus inside, traps Tab, closes on Escape and
 * optional backdrop click. The page behind it is made inert by the parent.
 */
export function ModalShell({
  labelledBy,
  role = 'dialog',
  className,
  onClose,
  closeOnBackdrop = false,
  focusKey,
  children,
}: ModalShellProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, [focusKey]);

  useEffect(() => {
    if (!onClose) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (element) => element.getClientRects().length > 0,
    );
    if (items.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (active === dialog || !dialog.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleBackdrop = (event: MouseEvent<HTMLDivElement>) => {
    if (closeOnBackdrop && onClose && event.target === event.currentTarget) onClose();
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={handleBackdrop}>
      <div
        ref={dialogRef}
        className={className}
        role={role}
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        {children}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Import / analysis modal                                             */
/* ------------------------------------------------------------------ */

interface UploadModalProps {
  state: UploadUiState;
  /** Cancels an active import, or closes the error dialog. */
  onClose: () => void;
  onRetry: () => void;
}

export function UploadModal({ state, onClose, onRetry }: UploadModalProps) {
  const uploading = state.phase === 'uploading';
  const analyzing = state.phase === 'analyzing';
  const failed = state.phase === 'error';
  const elapsed = useElapsed(analyzing);

  if (state.phase === 'idle') return null;

  const percent = Math.round(state.progress * 100);
  const local = Boolean(state.local);
  const vod = Boolean(state.vod);
  const stage = state.stage;
  const indeterminate = uploading && vod && state.progress <= 0;
  const limitHint = vod
    ? local
      ? VOD_HOSTED_LIMIT_HINT
      : VOD_SERVER_LIMIT_HINT
    : local
      ? `MP4 · MOV · M4V · WebM · MKV · up to ${MAX_BROWSER_UPLOAD_MB} MB`
      : UPLOAD_LIMIT_HINT;

  return (
    <ModalShell
      labelledBy="upload-modal-title"
      role={failed ? 'alertdialog' : 'dialog'}
      className={`modal upload-modal${failed ? ' is-error' : ''}`}
      onClose={onClose}
      closeOnBackdrop={failed}
      focusKey={state.phase}
    >
      <div className="modal-top">
        <span className={`modal-icon${failed ? ' is-error' : ''}`}>
          {failed ? (
            <CircleAlert size={23} aria-hidden="true" />
          ) : vod ? (
            <Link2 size={23} aria-hidden="true" />
          ) : (
            <Upload size={23} aria-hidden="true" />
          )}
        </span>
        <button
          type="button"
          className="icon-btn modal-close"
          onClick={onClose}
          aria-label={failed ? 'Close import dialog' : 'Cancel import'}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      {failed ? (
        <>
          <span className="modal-kicker">{vod ? 'VOD check failed' : 'Import failed'}</span>
          <h2 className="modal-title" id="upload-modal-title">
            {vod ? 'That VOD link didn\u0027t work.' : 'That stream didn\u0027t make it in.'}
          </h2>
          <p className="modal-copy">
            {state.fileName ? <b>{state.fileName}</b> : vod ? 'That link' : 'The file'}{' '}
            {vod ? 'could not be checked.' : 'could not be imported.'}{' '}
            {state.error || UPLOAD_FORMAT_ERROR}
          </p>
          <div className="modal-actions">
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              {vod ? 'Try another link' : 'Choose another file'}
            </button>
            <button type="button" className="btn btn-quiet" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="modal-kicker">{vod ? 'Check VOD link' : 'Import stream'}</span>
          <h2 className="modal-title" id="upload-modal-title">
            {uploading
              ? vod
                ? local
                  ? stage === 'analyzing'
                    ? 'Reading your VOD audio.'
                    : stage === 'assembling'
                      ? 'Building your VOD video.'
                      : 'Fetching your VOD in the browser.'
                  : 'Fetching your VOD.'
                : local
                  ? 'Reading your file.'
                  : 'Sending your stream up.'
              : 'Finding the good parts.'}
          </h2>
          <p className="modal-copy">
            {uploading
              ? vod
                ? local
                  ? stage === 'analyzing'
                    ? 'Keep this tab open while Clutch reads the VOD audio and finds the good parts. Long VODs can take a few minutes.'
                    : stage === 'assembling'
                      ? 'Keep this tab open while Clutch joins the VOD into one video. Long VODs can take a moment.'
                      : 'Keep this tab open while Clutch downloads the VOD and prepares it in this browser. Long VODs can take a moment.'
                  : 'Keep this tab open while Clutch downloads the VOD and reads it. Long VODs can take a moment.'
                : local
                  ? 'Keep this tab open while Clutch reads the file. It stays in this browser for next time.'
                  : 'Keep this tab open while the file uploads. Big VODs can take a moment.'
              : 'Clutch is reading the audio and scoring every stretch of the stream. Long streams can take a minute.'}
          </p>

          <div className="progress-block">
            <div
              className="progress-track"
              role="progressbar"
              aria-label={vod ? 'VOD link progress' : 'Import progress'}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={uploading && !indeterminate ? percent : undefined}
            >
              <span
                className={uploading && !indeterminate ? '' : 'is-indeterminate'}
                style={uploading && !indeterminate ? { width: `${Math.max(5, percent)}%` } : undefined}
              />
            </div>
            <div className="progress-meta">
              <span>
                {uploading
                  ? vod
                    ? stage === 'analyzing'
                      ? `Reading VOD audio ${percent}%`
                      : stage === 'assembling'
                        ? 'Building VOD video…'
                        : percent > 0 && !indeterminate
                          ? `Downloading VOD ${percent}%`
                          : 'Downloading VOD…'
                    : local
                      ? `Reading file ${percent}%`
                      : `Uploading ${percent}%`
                  : 'Analyzing audio…'}
              </span>
              <span>{uploading ? limitHint : `${formatTime(elapsed)} elapsed`}</span>
            </div>
          </div>

          <p className="modal-tip">
            {analyzing && elapsed > 14
              ? 'Long streams take a little longer. Almost there.'
              : 'Tip: streams with clear reactions and commentary make the best clips.'}
          </p>
        </>
      )}
    </ModalShell>
  );
}

/* ------------------------------------------------------------------ */
/* Live capture modal                                                  */
/* ------------------------------------------------------------------ */

interface LiveModalProps {
  open: boolean;
  connecting: boolean;
  error?: string | null;
  windowSeconds: number;
  onWindowChange: (seconds: number) => void;
  onStart: (request: { kind: 'twitch' | 'url'; value: string; autoClip: boolean }) => void;
  onClose: () => void;
}

export function LiveModal({
  open,
  connecting,
  error,
  windowSeconds,
  onWindowChange,
  onStart,
  onClose,
}: LiveModalProps) {
  const [mode, setMode] = useState<'twitch' | 'url'>('twitch');
  const [url, setUrl] = useState('');
  const [autoClip, setAutoClip] = useState(LIVE_BUFFER_ENABLED);

  useEffect(() => {
    if (open) {
      setMode('twitch');
      setUrl('');
      setAutoClip(LIVE_BUFFER_ENABLED);
    }
  }, [open]);

  if (!open) return null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (connecting || !url.trim()) return;
    onStart({ kind: mode, value: url, autoClip: LIVE_BUFFER_ENABLED && autoClip });
  };

  const switchToStreamUrl = () => {
    setMode('url');
    if (!/^https?:\/\//i.test(url.trim())) setUrl('');
  };

  return (
    <ModalShell
      labelledBy="live-modal-title"
      className="modal live-modal"
      onClose={onClose}
      closeOnBackdrop={!connecting}
      focusKey={connecting ? 'connecting' : 'idle'}
    >
      <div className="modal-top">
        <span className={`modal-icon${error ? ' is-error' : ''}`}>
          <Radio size={23} aria-hidden="true" />
        </span>
        <button
          type="button"
          className="icon-btn modal-close"
          onClick={onClose}
          aria-label={connecting ? 'Cancel live connection' : 'Close live dialog'}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <span className="modal-kicker">Live capture</span>
      <h2 className="modal-title" id="live-modal-title">
        {connecting
          ? 'Tuning in to the stream.'
          : mode === 'twitch'
            ? 'Watch Twitch. Clip it live.'
            : 'Clip the stream while it runs.'}
      </h2>
      <p className="modal-copy">
        {mode === 'twitch'
          ? LIVE_BUFFER_ENABLED
            ? 'Enter a Twitch channel. The stream plays inside Clutch, and Clutch cuts clips while it keeps running.'
            : 'Enter a Twitch channel. The stream plays inside Clutch. Press Capture to clip the latest seconds when something happens.'
          : LIVE_BUFFER_ENABLED
            ? 'Paste a live stream URL. Clutch keeps the last few seconds ready, so you can cut a vertical clip the moment something happens. The stream keeps running.'
            : 'Paste a live stream URL. Clutch cuts a clip when you press Capture. No live buffer runs in the background.'}
      </p>

      <form className="live-form" onSubmit={handleSubmit}>
        <div className="segmented live-source-tabs" role="group" aria-label="Live stream source">
          <button
            type="button"
            className={`segment${mode === 'twitch' ? ' is-active' : ''}`}
            aria-pressed={mode === 'twitch'}
            disabled={connecting}
            onClick={() => setMode('twitch')}
          >
            Twitch channel
          </button>
          <button
            type="button"
            className={`segment${mode === 'url' ? ' is-active' : ''}`}
            aria-pressed={mode === 'url'}
            disabled={connecting}
            onClick={() => setMode('url')}
          >
            Stream URL
          </button>
        </div>

        <div className="live-field">
          <label className="field-label" htmlFor="live-url">
            {mode === 'twitch' ? 'Twitch channel or link' : 'Live stream URL'}
          </label>
          <input
            id="live-url"
            className="text-input live-url-input"
            type="text"
            inputMode={mode === 'twitch' ? 'text' : 'url'}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={url}
            disabled={connecting}
            onChange={(event) => setUrl(event.target.value)}
            placeholder={
              mode === 'twitch' ? 'shroud or https://twitch.tv/shroud' : 'https://example.com/live/stream.m3u8'
            }
          />
          <p className="live-help">
            {mode === 'twitch'
              ? 'Type a channel name or paste a twitch.tv link. The official Twitch player opens in Clutch.'
              : 'HLS playlist (.m3u8), RTMP URL, or another live stream URL that FFmpeg can open.'}
          </p>
        </div>

        {LIVE_BUFFER_ENABLED && (
          <div className="live-auto-row">
            <div className="live-window-copy">
              <span className="field-label">Auto-clip while I watch</span>
              <span className="live-help">
                Clutch cuts a clip by itself when the stream gets loud, and at least every 40 seconds. Longer windows wait longer between cuts.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoClip}
              aria-label="Auto-clip while I watch"
              className={`switch${autoClip ? ' is-on' : ''}`}
              disabled={connecting}
              onClick={() => setAutoClip((previous) => !previous)}
            >
              <span aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="live-window-row">
          <div className="live-window-copy">
            <span className="field-label">Capture window</span>
            <span className="live-help">How much recent stream each clip keeps.</span>
          </div>
          <div className="segmented live-window" role="group" aria-label="Capture window">
            {LIVE_WINDOW_OPTIONS.map((seconds) => (
              <button
                key={seconds}
                type="button"
                className={`segment${windowSeconds === seconds ? ' is-active' : ''}`}
                aria-pressed={windowSeconds === seconds}
                disabled={connecting}
                onClick={() => onWindowChange(seconds)}
              >
                {formatLiveWindow(seconds)}
              </button>
            ))}
          </div>
        </div>

        {error && (
          <p className="live-error" role="alert">
            <CircleAlert size={15} aria-hidden="true" />
            <span>{error}</span>
          </p>
        )}

        {error && mode === 'twitch' && !connecting && (
          <div className="live-fallback">
            <button type="button" className="btn btn-quiet btn-sm" onClick={switchToStreamUrl}>
              Use a stream URL instead
            </button>
          </div>
        )}

        {connecting && (
          <div className="progress-block live-progress">
            <div className="progress-track" role="progressbar" aria-label="Live stream connection progress">
              <span className="is-indeterminate" />
            </div>
            <div className="progress-meta">
              <span>Connecting to live stream…</span>
              <span>Up to 25 seconds</span>
            </div>
          </div>
        )}

        <div className="modal-actions">
          <button type="submit" className="btn btn-primary" disabled={connecting || !url.trim()}>
            {connecting ? (
              <LoaderCircle size={16} className="spin" aria-hidden="true" />
            ) : (
              <Radio size={16} aria-hidden="true" />
            )}
            <span>{connecting ? 'Connecting…' : mode === 'twitch' ? 'Watch & clip' : 'Go live'}</span>
          </button>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {connecting ? 'Cancel' : 'Close'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

/* ------------------------------------------------------------------ */
/* VOD link modal                                                      */
/* ------------------------------------------------------------------ */

export interface VodDraft {
  url: string;
  start: string;
  length: string;
}

interface VodModalProps {
  open: boolean;
  initialDraft?: VodDraft;
  onCheck: (url: string, range: VodRange | null, draft: VodDraft) => void;
  onClose: () => void;
}

export function VodModal({ open, initialDraft, onCheck, onClose }: VodModalProps) {
  const initialUrl = initialDraft?.url ?? '';
  const initialStart = initialDraft?.start ?? '';
  const initialLength = initialDraft?.length ?? '';
  const [url, setUrl] = useState(initialUrl);
  const [start, setStart] = useState(initialStart);
  const [length, setLength] = useState(initialLength);
  const [fieldError, setFieldError] = useState('');

  useEffect(() => {
    if (open) {
      setUrl(initialUrl);
      setStart(initialStart);
      setLength(initialLength);
      setFieldError('');
    }
  }, [open, initialUrl, initialStart, initialLength]);

  if (!open) return null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) return;
    const checked = normalizeVodRange(start, length);
    if (!checked.ok) {
      setFieldError(checked.error);
      return;
    }
    setFieldError('');
    onCheck(trimmed, checked.range, {
      url: trimmed,
      start: start.trim(),
      length: length.trim(),
    });
  };

  return (
    <ModalShell
      labelledBy="vod-modal-title"
      className="modal live-modal vod-modal"
      onClose={onClose}
      closeOnBackdrop
      focusKey="idle"
    >
      <div className="modal-top">
        <span className="modal-icon is-lime">
          <Link2 size={23} aria-hidden="true" />
        </span>
        <button
          type="button"
          className="icon-btn modal-close"
          onClick={onClose}
          aria-label="Close VOD link dialog"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <span className="modal-kicker">VOD link</span>
      <h2 className="modal-title" id="vod-modal-title">
        Check a VOD link.
      </h2>
      <p className="modal-copy">
        Paste a Twitch VOD link or a direct video link. Clutch reads the VOD, finds
        highlight moments, and lets you cut vertical clips.
      </p>

      <form className="live-form" onSubmit={handleSubmit}>
        <div className="live-field">
          <label className="field-label" htmlFor="vod-url">
            VOD link
          </label>
          <input
            id="vod-url"
            className="text-input live-url-input"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://www.twitch.tv/videos/123456789 or https://example.com/vod.mp4"
          />
          <p className="live-help">{VOD_LINK_HELP}</p>
        </div>

        <div className="vod-range-fields">
          <div className="live-field">
            <label className="field-label" htmlFor="vod-start">
              Start time (optional)
            </label>
            <input
              id="vod-start"
              className="text-input live-url-input"
              type="text"
              inputMode="text"
              autoComplete="off"
              spellCheck={false}
              value={start}
              onChange={(event) => {
                setStart(event.target.value);
                if (fieldError) setFieldError('');
              }}
              placeholder="0:30:00"
              aria-describedby="vod-range-help"
              aria-invalid={fieldError ? true : undefined}
            />
          </div>
          <div className="live-field">
            <label className="field-label" htmlFor="vod-length">
              Length (optional)
            </label>
            <input
              id="vod-length"
              className="text-input live-url-input"
              type="text"
              inputMode="text"
              autoComplete="off"
              spellCheck={false}
              value={length}
              onChange={(event) => {
                setLength(event.target.value);
                if (fieldError) setFieldError('');
              }}
              placeholder="45:00"
              aria-describedby="vod-range-help"
              aria-invalid={fieldError ? true : undefined}
            />
          </div>
        </div>
        <p className="live-help" id="vod-range-help">
          {VOD_RANGE_HELP}
        </p>
        {fieldError && (
          <p className="live-error" role="alert">
            <CircleAlert size={14} aria-hidden="true" />
            <span>{fieldError}</span>
          </p>
        )}

        <div className="modal-actions">
          <button type="submit" className="btn btn-primary" disabled={!url.trim()}>
            <Search size={16} aria-hidden="true" />
            <span>Check VOD</span>
          </button>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            Close
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

/* ------------------------------------------------------------------ */
/* Export modal                                                        */
/* ------------------------------------------------------------------ */

interface ExportModalProps {
  state: ExportUiState;
  onClose: () => void;
  onRetry: () => void;
}

export function ExportModal({ state, onClose, onRetry }: ExportModalProps) {
  const working = state.phase === 'working';
  const done = state.phase === 'done' && Boolean(state.url);
  const failed = state.phase === 'error';
  const elapsed = useElapsed(working);

  if (!working && !done && !failed) return null;

  const canClose = done || failed;
  const title = state.title || 'your clip';
  const hasCaptions = Boolean(state.hasCaptions);
  const hasHeader = Boolean(state.hasHeader);
  const layers: string[] = [];
  if (hasHeader) layers.push('title header');
  if (hasCaptions) layers.push('captions');
  const burnedIn = layers.join(' and ');
  const doneCopy = layers.length
    ? `The ${burnedIn} ${layers.length === 1 && hasHeader ? 'is' : 'are'} baked into the picture. Your download should start on its own.`
    : 'No captions or header were burned in. Your download should start on its own.';
  const ratioMeta = ASPECT_RATIOS[state.aspectRatio ?? DEFAULT_ASPECT_RATIO];
  const labelledBy = working
    ? 'export-modal-title'
    : done
      ? 'export-done-title'
      : 'export-error-title';
  const className = done ? 'modal result-modal' : `modal export-modal${failed ? ' is-error' : ''}`;

  return (
    <ModalShell
      labelledBy={labelledBy}
      role={failed ? 'alertdialog' : 'dialog'}
      className={className}
      onClose={canClose ? onClose : undefined}
      closeOnBackdrop={canClose}
      focusKey={state.phase}
    >
      {working && (
        <>
          <div className="modal-top">
            <span className="modal-icon is-lime">
              <LoaderCircle size={23} className="spin" aria-hidden="true" />
            </span>
            <span className="live-chip">
              <i aria-hidden="true" /> Rendering MP4
            </span>
          </div>
          <span className="modal-kicker">Export clip</span>
          <h2 className="modal-title" id="export-modal-title">
            Cutting &ldquo;{title}&rdquo;
          </h2>
          <p className="modal-copy">
            Clutch is rendering a real {ratioMeta.width}×{ratioMeta.height} MP4
            {burnedIn ? ` with the ${burnedIn} burned into the picture` : ' with no captions or header'}.
            Keep this tab open.
          </p>

          <div className="progress-block">
            <div className="progress-track progress-track-lg" role="progressbar" aria-label="Export progress">
              <span className="is-indeterminate" />
            </div>
            <div className="progress-meta">
              <span>Rendering in your workspace</span>
              <span>{formatTime(elapsed)} elapsed</span>
            </div>
          </div>

          <p className="modal-tip">
            {elapsed > 16
              ? 'Still rendering. Longer clips take a little more time to encode.'
              : 'The finished file downloads on its own. Clips up to 2 minutes can take longer.'}
          </p>
        </>
      )}

      {done && state.url && (
        <>
          <button
            type="button"
            className="icon-btn modal-close modal-close-abs"
            onClick={onClose}
            aria-label="Close export dialog"
          >
            <X size={18} aria-hidden="true" />
          </button>
          <div className="result-layout">
            <div
              className="result-phone"
              style={{ aspectRatio: `${ratioMeta.width} / ${ratioMeta.height}` }}
            >
              <video
                className="result-video"
                src={state.url}
                controls
                playsInline
                preload="metadata"
                aria-label={`Preview of exported clip: ${title}`}
              />
            </div>
            <div className="result-copy">
              <span className="modal-icon is-lime">
                <Check size={23} strokeWidth={3} aria-hidden="true" />
              </span>
              <span className="modal-kicker">Export complete</span>
              <h2 className="modal-title" id="export-done-title">
                Clip ready to post.
              </h2>
              <p className="modal-copy">{doneCopy}</p>
              <div className="result-file">
                <span className="result-file-icon" aria-hidden="true">
                  <Film size={17} />
                </span>
                <div>
                  <b>{state.fileName}</b>
                  <span>
                    {formatBytes(state.size ?? 0)} · {formatSeconds(state.duration ?? 0)} ·{' '}
                    {ratioMeta.width}×{ratioMeta.height} · MP4
                  </span>
                </div>
              </div>
              <div className="modal-actions">
                <a className="btn btn-primary" href={state.url} download={state.fileName}>
                  <Download size={16} aria-hidden="true" /> Download again
                </a>
                <button type="button" className="btn btn-quiet" onClick={onClose}>
                  Done
                </button>
              </div>
            </div>
          </div>
          <PublishPanel
            exportUrl={state.url}
            fileName={state.fileName ?? 'clutch-clip.mp4'}
            title={title}
            aspectRatio={state.aspectRatio}
            duration={state.duration}
          />
        </>
      )}

      {failed && (
        <>
          <div className="modal-top">
            <span className="modal-icon is-error">
              <CircleAlert size={23} aria-hidden="true" />
            </span>
            <button
              type="button"
              className="icon-btn modal-close"
              onClick={onClose}
              aria-label="Close export dialog"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <span className="modal-kicker">Export failed</span>
          <h2 className="modal-title" id="export-error-title">
            The cut didn&apos;t finish.
          </h2>
          <p className="modal-copy">{state.error || 'Something stopped the render. Try again.'}</p>
          <div className="modal-actions">
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              Try again
            </button>
            <button type="button" className="btn btn-quiet" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      )}
    </ModalShell>
  );
}

/* ------------------------------------------------------------------ */
/* Delete confirmation modal                                           */
/* ------------------------------------------------------------------ */

interface DeleteClipModalProps {
  open: boolean;
  title: string;
  kind: 'live' | 'upload';
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteClipModal({
  open,
  title,
  kind,
  deleting,
  onCancel,
  onConfirm,
}: DeleteClipModalProps) {
  if (!open) return null;
  const noun = kind === 'upload' ? 'uploaded stream' : 'live clip';
  return (
    <ModalShell
      labelledBy="delete-modal-title"
      role="alertdialog"
      className="modal delete-modal"
      onClose={deleting ? undefined : onCancel}
      closeOnBackdrop={!deleting}
      focusKey={deleting ? 'deleting' : 'idle'}
    >
      <div className="modal-top">
        <span className="modal-icon is-error">
          <Trash2 size={22} aria-hidden="true" />
        </span>
        <button
          type="button"
          className="icon-btn modal-close"
          onClick={onCancel}
          disabled={deleting}
          aria-label="Close delete dialog"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <span className="modal-kicker">Delete clip</span>
      <h2 className="modal-title" id="delete-modal-title">
        Delete &ldquo;{title}&rdquo;?
      </h2>
      <p className="modal-copy">
        This removes the {noun} and its edits from this browser. You cannot undo this.
      </p>
      <div className="modal-actions">
        <button type="button" className="btn btn-quiet" onClick={onCancel} disabled={deleting}>
          Keep clip
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm} disabled={deleting}>
          {deleting ? (
            <LoaderCircle size={16} className="spin" aria-hidden="true" />
          ) : (
            <Trash2 size={16} aria-hidden="true" />
          )}
          <span>{deleting ? 'Deleting…' : 'Delete clip'}</span>
        </button>
      </div>
    </ModalShell>
  );
}
