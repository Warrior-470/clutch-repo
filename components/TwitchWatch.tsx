'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Tv } from 'lucide-react';

const TWITCH_MIN_WIDTH = 400;
const TWITCH_MIN_HEIGHT = 300;

interface TwitchWatchProps {
  channel: string;
  streamTitle?: string;
}

/**
 * Embeds the official Twitch player so the stream can be watched inside Clutch.
 * Twitch requires a parent value for every host name that frames the player,
 * and it lays out its controls for a frame of at least 400 by 300 pixels.
 */
export default function TwitchWatch({ channel, streamTitle }: TwitchWatchProps) {
  const [parents, setParents] = useState<string[]>([]);
  const [scale, setScale] = useState(1);
  const [hidden, setHidden] = useState(
    () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  );
  const frameRef = useRef<HTMLDivElement>(null);

  // Remove the Twitch frame while the tab is hidden so its player stops.
  useEffect(() => {
    const syncVisibility = () => setHidden(document.visibilityState === 'hidden');
    const onPageHide = () => setHidden(true);
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', syncVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', syncVisibility);
    };
  }, []);

  useEffect(() => {
    const hosts = new Set<string>();
    const addHost = (value: string) => {
      try {
        const host = new URL(value).hostname;
        if (host) hosts.add(host);
      } catch {
        // Ignore a value that is not a readable URL.
      }
    };
    const own = window.location.hostname;
    if (own) hosts.add(own);
    if (own === 'localhost' || own === '127.0.0.1') hosts.add('localhost');
    if (document.referrer) addHost(document.referrer);
    const ancestors = window.location.ancestorOrigins;
    if (ancestors) {
      for (let index = 0; index < ancestors.length; index += 1) addHost(ancestors[index]);
    }
    setParents([...hosts]);
  }, []);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const update = () => {
      const width = frame.clientWidth;
      setScale(width > 0 && width < TWITCH_MIN_WIDTH ? width / TWITCH_MIN_WIDTH : 1);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(frame);
    return () => observer.disconnect();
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

  const scaled = scale < 1;

  return (
    <section className="twitch-watch card" aria-label="Twitch player">
      <div
        className="twitch-watch-frame"
        ref={frameRef}
        style={scaled ? { height: (TWITCH_MIN_HEIGHT + 2) * scale } : undefined}
      >
        {src && !hidden ? (
          <iframe
            key={src}
            src={src}
            title={`Twitch stream from ${channel}`}
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
            allowFullScreen
            style={
              scaled
                ? {
                    width: TWITCH_MIN_WIDTH,
                    height: TWITCH_MIN_HEIGHT,
                    transform: `scale(${scale})`,
                    transformOrigin: 'top left',
                  }
                : undefined
            }
          />
        ) : hidden ? (
          <div className="twitch-watch-loading">Player paused while this tab is hidden.</div>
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
