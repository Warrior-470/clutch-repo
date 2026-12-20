'use client';

import type { CSSProperties } from 'react';
import { formatTime } from '@/lib/captions';
import type { StreamSource } from '@/lib/types';

export interface TimelineClip {
  id: string;
  title: string;
  start: number;
  end: number;
}

interface TimelineProps {
  clips: TimelineClip[];
  selectedId: string;
  source: StreamSource;
  absTime: number;
  onSelect: (id: string) => void;
}

function sampleBars(energy: number[], maxBars = 132): number[] {
  if (!energy.length) return new Array(72).fill(0.28);
  if (energy.length <= maxBars) return energy;
  const bars: number[] = [];
  const bucket = energy.length / maxBars;
  for (let i = 0; i < maxBars; i++) {
    const from = Math.floor(i * bucket);
    const to = Math.max(from + 1, Math.min(energy.length, Math.floor((i + 1) * bucket)));
    let sum = 0;
    let peak = 0;
    for (let j = from; j < to; j++) {
      sum += energy[j] ?? 0;
      peak = Math.max(peak, energy[j] ?? 0);
    }
    bars.push((sum / (to - from)) * 0.58 + peak * 0.42);
  }
  return bars;
}

export default function Timeline({ clips, selectedId, source, absTime, onSelect }: TimelineProps) {
  const bars = sampleBars(source.energy);
  const duration = Math.max(0.1, source.duration);
  const playheadPct = Math.min(100, Math.max(0, (absTime / duration) * 100));
  const showFlags = duration <= 300;
  const tickValues = [0, 0.25, 0.5, 0.75, 1];
  const energyLabel = source.evenSplit
    ? 'Even split (no usable audio)'
    : source.transcript
      ? 'Loudness + speech energy'
      : 'Loudness energy';

  // Clips that overlap in time sit in separate lanes on touch screens, so one
  // clip never covers another clip's tap area.
  const laneEnds: number[] = [];
  const laneById = new Map<string, number>();
  for (const clip of [...clips].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const lane = laneEnds.findIndex((end) => end <= clip.start + 0.001);
    if (lane === -1) {
      laneEnds.push(clip.end);
      laneById.set(clip.id, laneEnds.length - 1);
    } else {
      laneEnds[lane] = clip.end;
      laneById.set(clip.id, lane);
    }
  }
  const laneCount = Math.max(1, laneEnds.length);
  const timelineStyle = { '--lanes': String(laneCount) } as CSSProperties;

  return (
    <section className="timeline-card card" aria-label="Stream energy timeline">
      <div className="timeline-head">
        <div className="timeline-heading">
          <span className="panel-kicker">Stream energy</span>
          <h2 className="panel-title">Where it pops</h2>
        </div>
        <div className="timeline-legend" aria-hidden="true">
          <span className="legend-item">
            <i className="legend-swatch legend-lime" /> Selected clip
          </span>
          <span className="legend-item">
            <i className="legend-swatch legend-coral" /> {energyLabel}
          </span>
          <span className="legend-hint">Click a moment to load it</span>
        </div>
      </div>

      <div
        className={`timeline-chart${laneCount > 1 ? ' has-lanes' : ''}`}
        style={timelineStyle}
      >
        <div className="timeline-bars" aria-hidden="true">
          {bars.map((value, index) => {
            const height = Math.max(7, Math.min(100, value * 100));
            const tone = value >= 0.68 ? 'high' : value >= 0.42 ? 'mid' : 'low';
            return <span key={index} className={`energy-bar energy-${tone}`} style={{ height: `${height}%` }} />;
          })}
        </div>

        <div className="timeline-highlights">
          {clips.map((clip, index) => {
            const selected = clip.id === selectedId;
            let left = (clip.start / duration) * 100;
            let width = ((clip.end - clip.start) / duration) * 100;
            width = Math.max(0.7, Math.min(100, width));
            left = Math.max(0, Math.min(100 - width, left));
            const clipStyle = {
              left: `${left}%`,
              width: `${width}%`,
              '--lane': String(laneById.get(clip.id) ?? 0),
            } as CSSProperties;
            return (
              <button
                key={clip.id}
                type="button"
                className={`highlight${selected ? ' is-active' : ''}`}
                style={clipStyle}
                onClick={() => onSelect(clip.id)}
                aria-label={`Load moment ${index + 1}: ${clip.title}`}
                title={`${String(index + 1).padStart(2, '0')} · ${clip.title}`}
              >
                {(showFlags || selected) && (
                  <span className="highlight-flag">{String(index + 1).padStart(2, '0')}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="timeline-playhead" style={{ left: `${playheadPct}%` }} aria-hidden="true" />
      </div>

      <div className="timeline-ticks" aria-hidden="true">
        {tickValues.map((p, index) => (
          <span
            key={p}
            className={`tick-label${index === 0 ? ' tick-first' : ''}${index === tickValues.length - 1 ? ' tick-last' : ''}`}
            style={{ left: `${p * 100}%` }}
          >
            {formatTime(duration * p)}
          </span>
        ))}
      </div>
    </section>
  );
}
