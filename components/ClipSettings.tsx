'use client';

import type { CSSProperties } from 'react';
import {
  ArrowUpRight,
  Check,
  Crop,
  Download,
  Layers,
  LoaderCircle,
  RotateCcw,
} from 'lucide-react';
import { CAPTION_STYLE_IDS, CAPTION_STYLE_META, formatSeconds, formatTime } from '@/lib/captions';
import type {
  CaptionStyleId,
  FrameLayout,
  Moment,
} from '@/lib/types';

interface ClipSettingsProps {
  moment: Moment;
  header: string;
  recommendedTitles: string[];
  recommendedHeaders: string[];
  title: string;
  clipStart: number;
  clipEnd: number;
  duration: number;
  captionStyle: CaptionStyleId;
  layout: FrameLayout;
  focusX: number;
  captionsOn: boolean;
  hasCues: boolean;
  exporting: boolean;
  onTitleChange: (value: string) => void;
  onHeaderChange: (value: string) => void;
  onHeaderBlur: () => void;
  onTitleBlur: () => void;
  onLayoutChange: (value: FrameLayout) => void;
  onFocusChange: (value: number) => void;
  onStyleChange: (value: CaptionStyleId) => void;
  onToggleCaptions: () => void;
  onTrimStart: (value: number) => void;
  onTrimEnd: (value: number) => void;
  onResetTrim: () => void;
  onExport: () => void;
}

const FACTOR_ROWS: Array<{ key: 'hook' | 'energy' | 'emotion' | 'pacing'; label: string }> = [
  { key: 'hook', label: 'Hook' },
  { key: 'energy', label: 'Energy' },
  { key: 'emotion', label: 'Emotion' },
  { key: 'pacing', label: 'Pacing' },
];

export default function ClipSettings({
  moment,
  header,
  recommendedTitles,
  recommendedHeaders,
  title,
  clipStart,
  clipEnd,
  duration,
  captionStyle,
  layout,
  focusX,
  captionsOn,
  hasCues,
  exporting,
  onTitleChange,
  onHeaderChange,
  onHeaderBlur,
  onTitleBlur,
  onLayoutChange,
  onFocusChange,
  onStyleChange,
  onToggleCaptions,
  onTrimStart,
  onTrimEnd,
  onResetTrim,
  onExport,
}: ClipSettingsProps) {
  const clipLength = Math.max(0.1, clipEnd - clipStart);
  const trimDirty = Math.abs(clipStart - moment.start) > 0.05 || Math.abs(clipEnd - moment.end) > 0.05;
  const startPct = Math.min(100, Math.max(0, (clipStart / duration) * 100));
  const endPct = Math.min(100, Math.max(0, (clipEnd / duration) * 100));
  const focusPct = Math.round(focusX * 100);
  const startStyle = { '--fill': `${startPct}%` } as CSSProperties;
  const endStyle = { '--fill': `${endPct}%` } as CSSProperties;
  const focusStyle = { '--fill': `${focusPct}%` } as CSSProperties;

  return (
    <aside className="settings-panel card" aria-label="Clip settings">
      <div className="panel-head settings-head">
        <div>
          <span className="panel-kicker">Clip studio</span>
          <h2 className="panel-title">Make it yours</h2>
        </div>
        <span className="ratio-chip">9:16</span>
      </div>

      <div className="settings-scroll">
        <div className="setting-block setting-first">
          <label className="field-label" htmlFor="clip-title">
            Clip title
          </label>
          <input
            id="clip-title"
            className="text-input"
            type="text"
            value={title}
            maxLength={64}
            spellCheck={false}
            onChange={(event) => onTitleChange(event.target.value)}
            onBlur={onTitleBlur}
            placeholder="Name this moment"
          />
          <p className="clip-why">{moment.summary}</p>
          {recommendedTitles.length > 0 && (
            <div className="suggest-block" role="group" aria-label="Recommended titles">
              <span className="suggest-label">Recommended titles</span>
              <div className="suggest-list">
                {recommendedTitles.map((option) => {
                  const active = title.trim().toUpperCase() === option.trim().toUpperCase();
                  return (
                    <button
                      key={option}
                      type="button"
                      className={`suggest-chip${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      onClick={() => onTitleChange(option)}
                    >
                      {option}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="setting-block">
          <label className="field-label" htmlFor="clip-header">
            Clip header
          </label>
          <input
            id="clip-header"
            className="text-input"
            type="text"
            value={header}
            maxLength={32}
            spellCheck={false}
            onChange={(event) => onHeaderChange(event.target.value)}
            onBlur={onHeaderBlur}
            placeholder="CLUTCH / HIGHLIGHT 01"
          />
          <p className="clip-why">Top text on the clip, next to the score.</p>
          {recommendedHeaders.length > 0 && (
            <div className="suggest-block" role="group" aria-label="Recommended headers">
              <span className="suggest-label">Recommended headers</span>
              <div className="suggest-list">
                {recommendedHeaders.map((option) => {
                  const active = header.trim().toUpperCase() === option.toUpperCase();
                  return (
                    <button
                      key={option}
                      type="button"
                      className={`suggest-chip${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      onClick={() => onHeaderChange(option)}
                    >
                      {option}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="pulse-grid" aria-label="Why Clutch picked this moment">
          {FACTOR_ROWS.map((factor) => {
            const value = moment.factors[factor.key];
            return (
              <div className="pulse-item" key={factor.key}>
                <div className="pulse-top">
                  <span>{factor.label}</span>
                  <b>{value}</b>
                </div>
                <div className="pulse-bar">
                  <i style={{ width: `${value}%` }} />
                </div>
              </div>
            );
          })}
        </div>

        <div className="setting-rule" />

        <div className="setting-block">
          <div className="setting-head">
            <span className="setting-label">Frame</span>
            <span className="setting-hint">{layout === 'crop' ? 'Fill the 9:16 screen' : 'Full stream, blurred backdrop'}</span>
          </div>
          <div className="segmented" role="group" aria-label="Frame layout">
            <button
              type="button"
              className={`segment${layout === 'crop' ? ' is-active' : ''}`}
              aria-pressed={layout === 'crop'}
              onClick={() => onLayoutChange('crop')}
            >
              <Crop size={14} aria-hidden="true" /> Crop
            </button>
            <button
              type="button"
              className={`segment${layout === 'blur' ? ' is-active' : ''}`}
              aria-pressed={layout === 'blur'}
              onClick={() => onLayoutChange('blur')}
            >
              <Layers size={14} aria-hidden="true" /> Blur
            </button>
          </div>
          {layout === 'crop' && (
            <label className="slider-row focus-row">
              <span>Focus</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={focusX}
                style={focusStyle}
                onChange={(event) => onFocusChange(Number(event.target.value))}
                aria-label="Horizontal focus for the crop"
              />
              <b>{focusPct}%</b>
            </label>
          )}
        </div>

        <div className="setting-rule" />

        <div className="setting-block">
          <div className="setting-head">
            <span className="setting-label">Captions</span>
            <button
              type="button"
              role="switch"
              aria-checked={captionsOn}
              aria-label="Captions on or off"
              className={`switch${captionsOn ? ' is-on' : ''}`}
              onClick={onToggleCaptions}
              disabled={!hasCues}
            >
              <span />
            </button>
          </div>

          {hasCues ? (
            <div className={`style-grid${captionsOn ? '' : ' is-off'}`} role="group" aria-label="Caption style">
              {CAPTION_STYLE_IDS.map((id) => {
                const meta = CAPTION_STYLE_META[id];
                const active = captionStyle === id && captionsOn;
                return (
                  <button
                    key={id}
                    type="button"
                    className={`style-tile${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => onStyleChange(id)}
                  >
                    <span className={`style-sample sample-${id}`} aria-hidden="true">
                      {id === 'punch' && (
                        <>
                          NO <em>WAY</em>
                        </>
                      )}
                      {id === 'clean' && (
                        <>
                          No <em>way</em>
                        </>
                      )}
                      {id === 'flare' && (
                        <>
                          SO <em>CLOSE</em>
                        </>
                      )}
                    </span>
                    <span className="style-meta">
                      <span className="style-name">{meta.label}</span>
                      <span className="style-sub">{meta.sub}</span>
                    </span>
                    {active && (
                      <span className="style-check" aria-hidden="true">
                        <Check size={10} strokeWidth={3} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="empty-hint">
              No transcript is attached to this stream. Clips still export, without captions.
            </p>
          )}
        </div>

        <div className="setting-rule" />

        <div className="setting-block">
          <div className="setting-head">
            <span className="setting-label">Trim</span>
            <button
              type="button"
              className="link-btn"
              onClick={onResetTrim}
              disabled={!trimDirty}
              title="Reset to the suggested cut"
            >
              <RotateCcw size={11} aria-hidden="true" /> Reset
            </button>
          </div>
          <label className="trim-row">
            <span>In</span>
            <input
              type="range"
              min={0}
              max={duration}
              step={0.1}
              value={clipStart}
              style={startStyle}
              onChange={(event) => onTrimStart(Number(event.target.value))}
              aria-label="Clip start time"
            />
            <b>{formatTime(clipStart)}</b>
          </label>
          <label className="trim-row">
            <span>Out</span>
            <input
              type="range"
              min={0}
              max={duration}
              step={0.1}
              value={clipEnd}
              style={endStyle}
              onChange={(event) => onTrimEnd(Number(event.target.value))}
              aria-label="Clip end time"
            />
            <b>{formatTime(clipEnd)}</b>
          </label>
        </div>
      </div>

      <div className="export-box">
        <button type="button" className="btn btn-primary export-btn" onClick={onExport} disabled={exporting}>
          {exporting ? (
            <LoaderCircle size={18} className="spin" aria-hidden="true" />
          ) : (
            <Download size={18} aria-hidden="true" />
          )}
          <span>{exporting ? 'Rendering clip…' : 'Export vertical clip'}</span>
          <span className="export-arrow" aria-hidden="true">
            <ArrowUpRight size={16} />
          </span>
        </button>
        <p className="export-note">
          <span>MP4</span> · 1080×1920 · 30 fps · {formatSeconds(clipLength)}
          <span className="export-note-sep">·</span>
          {captionsOn ? 'captions on' : 'no captions'}
        </p>
      </div>
    </aside>
  );
}
