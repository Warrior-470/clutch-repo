'use client';

import { useEffect, useMemo, useState } from 'react';
import { ExternalLink, Tv } from 'lucide-react';

interface TwitchWatchProps {
  channel: string;
  streamTitle?: string;
}

/**
 * Embeds the official Twitch player so the stream can be watched inside Clutch.
 * Twitch requires a parent value for every host name that frames the player.
 */
export default function TwitchWatch({ channel, streamTitle }: TwitchWatchProps) {
  const [parents, setParents] = useState<string[]>([]);

  useEffect(() => {
    const hosts = new Set<string>();
    const own = window.location.hostname;
    if (own) hosts.add(own);
    if (own === 'localhost' || own === '127.0.0.1') hosts.add('localhost');
    try {
      const referred = document.referrer ? new URL(document.referrer).hostname : '';
      if (referred) hosts.add(referred);
    } catch {
      // Ignore a referrer that is not a readable URL.
    }
    setParents([...hosts]);
  }, []);

  const src = useMemo(() => {
    if (parents.length === 0) return '';
    const params = new URLSearchParams();
    params.set('channel', channel);
    for (const parent of parents) params.append('parent', parent);
    params.set('autoplay', 'true');
    params.set('muted', 'true');
    return `https://player.twitch.tv/?${params.toString()}`;
  }, [channel, parents]);

  return (
    <section className="twitch-watch card" aria-label="Twitch player">
      <div className="twitch-watch-frame">
        {src ? (
          <iframe
            key={src}
            src={src}
            title={`Twitch stream from ${channel}`}
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
          />
        ) : (
          <div className="twitch-watch-loading">Loading the Twitch player…</div>
        )}
      </div>
      <div className="twitch-watch-copy">
        <span className="live-watch-kicker">
          <Tv size={14} aria-hidden="true" />
          Watching on Twitch
        </span>
        <h2 className="twitch-watch-title">twitch.tv/{channel}</h2>
        {streamTitle && <p className="twitch-watch-stream">{streamTitle}</p>}
        <p className="twitch-watch-help">
          Play the stream here. Clips land in the workspace below while the stream keeps running.
        </p>
        <a
          className="btn btn-ghost btn-sm twitch-watch-link"
          href={`https://www.twitch.tv/${channel}`}
          target="_blank"
          rel="noreferrer"
        >
          <ExternalLink size={14} aria-hidden="true" />
          Open on Twitch
        </a>
      </div>
    </section>
  );
}
