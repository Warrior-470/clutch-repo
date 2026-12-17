'use client';

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Check, CircleAlert, Download, Film, LoaderCircle, Upload, X } from 'lucide-react';
import { formatBytes, formatSeconds, formatTime } from '@/lib/captions';
import { UPLOAD_FORMAT_ERROR, UPLOAD_LIMIT_HINT } from '@/lib/upload';
import type { ExportUiState, UploadUiState } from '@/lib/client/ui-state';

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
function ModalShell({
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
          {failed ? <CircleAlert size={23} aria-hidden="true" /> : <Upload size={23} aria-hidden="true" />}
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
          <span className="modal-kicker">Import failed</span>
          <h2 className="modal-title" id="upload-modal-title">
            That stream didn&apos;t make it in.
          </h2>
          <p className="modal-copy">
            {state.fileName ? <b>{state.fileName}</b> : 'The file'} could not be imported.{' '}
            {state.error || UPLOAD_FORMAT_ERROR}
          </p>
          <div className="modal-actions">
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              Choose another file
            </button>
            <button type="button" className="btn btn-quiet" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="modal-kicker">Import stream</span>
          <h2 className="modal-title" id="upload-modal-title">
            {uploading ? 'Sending your stream up.' : 'Finding the good parts.'}
          </h2>
          <p className="modal-copy">
            {uploading
              ? 'Keep this tab open while the file uploads. Big VODs can take a moment.'
              : 'Clutch is reading the audio and scoring every stretch of the stream. Long streams can take a minute.'}
          </p>

          <div className="progress-block">
            <div
              className="progress-track"
              role="progressbar"
              aria-label="Import progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={uploading ? percent : undefined}
            >
              <span
                className={uploading ? '' : 'is-indeterminate'}
                style={uploading ? { width: `${Math.max(5, percent)}%` } : undefined}
              />
            </div>
            <div className="progress-meta">
              <span>{uploading ? `Uploading ${percent}%` : 'Analyzing audio…'}</span>
              <span>{uploading ? UPLOAD_LIMIT_HINT : `${formatTime(elapsed)} elapsed`}</span>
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
            Clutch is rendering a real 1080×1920 MP4
            {hasCaptions ? ' with the captions burned into the picture' : ' without captions'}. Keep this
            tab open.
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
              : 'Most clips finish in under 30 seconds. The finished file downloads on its own.'}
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
            <div className="result-phone">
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
              <p className="modal-copy">
                {hasCaptions
                  ? 'The captions are baked into the picture. Your download should start on its own.'
                  : 'No captions were burned in. Your download should start on its own.'}
              </p>
              <div className="result-file">
                <span className="result-file-icon" aria-hidden="true">
                  <Film size={17} />
                </span>
                <div>
                  <b>{state.fileName}</b>
                  <span>
                    {formatBytes(state.size ?? 0)} · {formatSeconds(state.duration ?? 0)} · 1080×1920 · MP4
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
