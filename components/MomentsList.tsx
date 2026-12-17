'use client';

import type { CSSProperties } from 'react';
import { Clock, Sparkles } from 'lucide-react';
import { formatClipLength, formatTime } from '@/lib/captions';
import type { Moment } from '@/lib/types';

interface MomentsListProps {
  moments: Moment[];
  selectedId: string;
  onSelect: (id: string) => void;
  basis: string;
}

function tagTone(tag: string): 'coral' | 'lime' | 'gray' {
  if (/loud|energy|reaction|laugh|hype|peak/i.test(tag)) return 'coral';
  if (/clutch|comeback|finish|tactical/i.test(tag)) return 'lime';
  return 'gray';
}

export default function MomentsList({ moments, selectedId, onSelect, basis }: MomentsListProps) {
  return (
    <aside className="moments-panel card" aria-label="Top moments">
      <div className="panel-head">
        <div>
          <span className="panel-kicker">Ranked by punch</span>
          <h2 className="panel-title">Top moments</h2>
        </div>
        <span className="count-pill" aria-label={`${moments.length} moments`}>
          {String(moments.length).padStart(2, '0')}
        </span>
      </div>

      <div className="moments-list" role="listbox" aria-label="Ranked moments">
        {moments.map((moment, index) => {
          const selected = moment.id === selectedId;
          const ringStyle = { '--score': `${Math.round(moment.score * 3.6)}deg` } as CSSProperties;
          return (
            <button
              key={moment.id}
              type="button"
              role="option"
              aria-selected={selected}
              className={`moment-card${selected ? ' is-selected' : ''}`}
              onClick={() => onSelect(moment.id)}
            >
              <span className="moment-rank">{String(index + 1).padStart(2, '0')}</span>
              <span className="moment-main">
                <span className="moment-title">{moment.title}</span>
                <span className="moment-tags">
                  {moment.tags.slice(0, 2).map((tag) => (
                    <span key={tag} className={`tag tag-${tagTone(tag)}`}>
                      {tag}
                    </span>
                  ))}
                </span>
                <span className="moment-meta">
                  <Clock size={11} aria-hidden="true" />
                  {formatTime(moment.start)} – {formatTime(moment.end)}
                  <span className="meta-dot" />
                  {formatClipLength(moment.end - moment.start)}
                </span>
              </span>
              <span className="moment-score" style={ringStyle} aria-label={`Score ${moment.score} out of 100`}>
                <span>{moment.score}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="moments-foot">
        <Sparkles size={14} aria-hidden="true" />
        <span>{basis}</span>
      </div>
    </aside>
  );
}
