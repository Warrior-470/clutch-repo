import { LOCAL_RELAY_PROBE_MESSAGE, LOCAL_RELAY_PROBE_PARAM } from '@/lib/live';
import type { LiveSessionInfo } from '@/lib/types';
import type { StartLiveInput } from '@/lib/client/api';

const DEFAULT_LOCAL_RELAY_URLS = ['http://localhost:3000', 'http://127.0.0.1:3000'];
const PROBE_TIMEOUT_MS = 450;

export class LocalRelayUnavailableError extends Error {
  constructor() {
    super('The local relay is not available.');
    this.name = 'LocalRelayUnavailableError';
  }
}

function relayCandidates(): string[] {
  const configured = process.env.NEXT_PUBLIC_CLUTCH_LOCAL_RELAY_URL?.trim();
  if (configured) return [configured.replace(/\/+$/, '')];
  return [...DEFAULT_LOCAL_RELAY_URLS];
}

function probeLocalRelay(baseUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || !document.body) {
      resolve(false);
      return;
    }
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText =
      'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;border:0';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      frame.remove();
      resolve(ok);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.data !== LOCAL_RELAY_PROBE_MESSAGE) return;
      finish(true);
    };
    const timer = window.setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    window.addEventListener('message', onMessage);
    frame.src = `${baseUrl}/api/live/relay/status?${LOCAL_RELAY_PROBE_PARAM}=1`;
    document.body.appendChild(frame);
  });
}

/**
 * Finds the local Node server on this computer. The iframe probe avoids a
 * console error when the local server is not running, so the hosted page can
 * fall back to its own Worker relay silently.
 */
export async function findLocalRelayBase(): Promise<string | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return null;
  const candidates = relayCandidates();
  const host = window.location.hostname;
  if (
    !candidates.includes(window.location.origin) &&
    (host === 'localhost' || host === '127.0.0.1' || host === '[::1]')
  ) {
    candidates.unshift(window.location.origin);
  }
  const probed = await Promise.all(candidates.map((base) => probeLocalRelay(base)));
  const found = probed.indexOf(true);
  return found >= 0 ? candidates[found] : null;
}

async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === 'string' && payload.error) return payload.error;
  } catch {
    // Use the fallback when the body is not JSON.
  }
  return fallback;
}

export async function startLocalRelaySession(
  baseUrl: string,
  input: StartLiveInput,
  signal: AbortSignal,
): Promise<LiveSessionInfo> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/live/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, relay: true }),
      signal,
    });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw new LocalRelayUnavailableError();
  }
  if (!response.ok) {
    if ([401, 403, 404, 405, 501, 503].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw new LocalRelayUnavailableError();
    }
    throw new Error(await responseError(response, 'Could not connect to this live stream.'));
  }
  let data: LiveSessionInfo;
  try {
    data = (await response.json()) as LiveSessionInfo;
  } catch {
    throw new LocalRelayUnavailableError();
  }
  if (!data || typeof data.id !== 'string' || !data.playbackUrl) {
    throw new LocalRelayUnavailableError();
  }
  return data;
}
