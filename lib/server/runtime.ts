/** True when the request runs in Cloudflare Workers rather than a Node.js server. */
export function isWorkersRuntime(): boolean {
  return typeof navigator !== 'undefined' && /^Cloudflare-Workers/i.test(navigator.userAgent);
}
