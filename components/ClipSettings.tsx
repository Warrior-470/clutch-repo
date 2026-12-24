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
import {
  ASPECT_RATIO_IDS,
  ASPECT_RATIOS,
  BACKDROP_COLOR_IDS,
  BACKDROP_COLORS,
  BACKDROP_PATTERN_IDS,
  BACKDROP_PATTERNS,
  BACKDROP_STYLE_IDS,
  backdropBackgroundCss,
  supportsCropLayout,
  type FrameSettings,
} from '@/lib/frames';
import { HEADER_MAX_CHARS, normalizeHeader } from '@/lib/header';
import type { CaptionStyleId, Moment } from '@/lib/types';

interface ClipSettingsProps {
  moment: Moment;
  recommendedTitles: string[];
  recommendedHeaders: string[];
  title: string;
  header: string;
  clipStart: number;
  clipEnd: number;
  duration: number;
  captionStyle: CaptionStyleId;
  frame: FrameSettings;
  focusX: number;
  captionsOn: boolean;
  hasCues: boolean;
  exporting: boolean;
  onTitleChange: (value: string) => void;
  onTitleBlur: () => void;
  onHeaderChange: (value: string) => void;
  onHeaderBlur: () => void;
  onFrameChange: (patch: Partial<FrameSettings>) => void;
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
  recommendedTitles,
  recommendedHeaders,
  title,
  header,
  clipStart,
  clipEnd,
  duration,
  captionStyle,
  frame,
  focusX,
  captionsOn,
  hasCues,
  exporting,
  onTitleChange,
  onTitleBlur,
  onHeaderChange,
  onHeaderBlur,
  onFrameChange,
  onFocusChange,
  onStyleChange,
  onToggleCaptions,
  onTrimStart,
  onTrimEnd,
  onResetTrim,
  onExport,
}: ClipSettingsProps) {
  const { aspectRatio, layout, backdrop: backdropStyle, backdropColor, backdropPattern } = frame;
  const ratioMeta = ASPECT_RATIOS[aspectRatio];
  const cropAllowed = supportsCropLayout(aspectRatio);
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
        <span className="ratio-chip">{aspectRatio}</span>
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
          <div className="header-field">
            <label className="field-label" htmlFor="clip-header">
              Title header
            </label>
            <input
              id="clip-header"
              className="text-input"
              type="text"
              value={header}
              maxLength={HEADER_MAX_CHARS}
              spellCheck={false}
              onChange={(event) => onHeaderChange(event.target.value)}
              onBlur={onHeaderBlur}
              placeholder="Text at the top of the clip"
            />
            <p className="clip-why">Shown at the top of the clip. Clear it to hide the header.</p>
            {recommendedHeaders.length > 0 && (
              <div className="suggest-block" role="group" aria-label="Recommended headers">
                <span className="suggest-label">Header ideas</span>
                <div className="suggest-list">
                  {recommendedHeaders.map((option) => {
                    const active = normalizeHeader(header).toUpperCase() === option.trim().toUpperCase();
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
            <span className="setting-label">Aspect ratio</span>
            <span className="setting-hint">
              {ratioMeta.width} × {ratioMeta.height}
            </span>
          </div>
          <div className="ratio-grid" role="group" aria-label="Aspect ratio">
            {ASPECT_RATIO_IDS.map((id) => {
              const meta = ASPECT_RATIOS[id];
              const active = aspectRatio === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`ratio-option${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  aria-label={`${id} ${meta.name}`}
                  title={`${meta.name} · ${meta.width} × ${meta.height}`}
                  onClick={() => onFrameChange({ aspectRatio: id })}
                >
                  <span
                    className="ratio-shape"
                    style={{ '--ar': meta.width / meta.height } as CSSProperties}
                    aria-hidden="true"
                  />
                  <b>{id}</b>
                  <span>{meta.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="setting-rule" />

        <div className="setting-block">
          <div className="setting-head">
            <span className="setting-label">Frame</span>
            <span className="setting-hint">
              {layout === 'crop' ? `Fill the ${aspectRatio} frame` : 'Fit video, styled background'}
            </span>
          </div>
          {cropAllowed ? (
            <div className="segmented" role="group" aria-label="Frame layout">
              <button
                type="button"
                className={`segment${layout === 'crop' ? ' is-active' : ''}`}
                aria-pressed={layout === 'crop'}
                onClick={() => onFrameChange({ layout: 'crop' })}
              >
                <Crop size={14} aria-hidden="true" /> Crop
              </button>
              <button
                type="button"
                className={`segment${layout === 'fit' ? ' is-active' : ''}`}
                aria-pressed={layout === 'fit'}
                onClick={() => onFrameChange({ layout: 'fit' })}
              >
                <Layers size={14} aria-hidden="true" /> Fit
              </button>
            </div>
          ) : (
            <p className="clip-why">
              This ratio always fits the whole video. Pick a background below.
            </p>
          )}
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
          {layout === 'fit' && (
            <div className="backdrop-panel">
              <div className="setting-head">
                <span className="setting-label">Outside the safe zone</span>
              </div>
              <p className="clip-why">Pick what fills the space around the video.</p>
              <div
                className="backdrop-style-grid"
                role="group"
                aria-label="Outside the safe zone style"
              >
                {BACKDROP_STYLE_IDS.map((style) => {
                  const active = backdropStyle === style;
                  const label = style === 'blur' ? 'Blur' : style === 'color' ? 'Color' : 'Pattern';
                  const sampleStyle =
                    style === 'blur'
                      ? undefined
                      : { background: backdropBackgroundCss(style, backdropColor, backdropPattern) };
                  return (
                    <button
                      key={style}
                      type="button"
                      className={`backdrop-tile${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      onClick={() => onFrameChange({ backdrop: style })}
                    >
                      <span
                        className={`backdrop-swatch backdrop-swatch-${style}`}
                        style={sampleStyle}
                        aria-hidden="true"
                      />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
              {(backdropStyle === 'color' || backdropStyle === 'pattern') && (
                <div className="backdrop-option-block">
                  <span className="suggest-label">
                    Color · {BACKDROP_COLORS[backdropColor].label}
                  </span>
                  <div className="color-row" role="group" aria-label="Background color">
                    {BACKDROP_COLOR_IDS.map((id) => {
                      const color = BACKDROP_COLORS[id];
                      const active = backdropColor === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          className={`color-dot${active ? ' is-active' : ''}`}
                          style={{ background: color.base }}
                          aria-label={`${color.label} background`}
                          aria-pressed={active}
                          title={color.label}
                          onClick={() => onFrameChange({ backdropColor: id })}
                        >
                          <span className="visually-hidden">{color.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {backdropStyle === 'pattern' && (
                <div className="backdrop-option-block">
                  <span className="suggest-label">
                    Pattern · {BACKDROP_PATTERNS[backdropPattern].label}
                  </span>
                  <div className="pattern-row" role="group" aria-label="Background pattern">
                    {BACKDROP_PATTERN_IDS.map((id) => {
                      const active = backdropPattern === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          className={`pattern-tile${active ? ' is-active' : ''}`}
                          aria-pressed={active}
                          onClick={() => onFrameChange({ backdropPattern: id })}
                        >
                          <span
                            className="pattern-swatch"
                            style={{
                              background: backdropBackgroundCss('pattern', backdropColor, id),
                            }}
                            aria-hidden="true"
                          />
                          <span>{BACKDROP_PATTERNS[id].label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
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
          <span>{exporting ? 'Rendering clip…' : `Export ${aspectRatio} clip`}</span>
          <span className="export-arrow" aria-hidden="true">
            <ArrowUpRight size={16} />
          </span>
        </button>
        <p className="export-note">
          <span>MP4</span> · {ratioMeta.width}×{ratioMeta.height} · 30 fps · {formatSeconds(clipLength)}
          <span className="export-note-sep">·</span>
          {captionsOn ? 'captions on' : 'no captions'}
        </p>
      </div>
    </aside>
  );
}
