function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface OAuthResultPageInput {
  ok: boolean;
  providerLabel?: string;
  message: string;
  returnTo: string;
  nonce: string;
}

/**
 * Small OAuth popup landing page. Success closes the popup so the panel can refresh accounts.
 * Errors stay open with a close button so the user can read the message.
 */
export function buildPublishOAuthResultPage({
  ok,
  providerLabel,
  message,
  returnTo,
  nonce,
}: OAuthResultPageInput): string {
  const label = providerLabel?.trim() || 'Account';
  const title = ok
    ? `${label} connected`
    : label === 'Account'
      ? 'Connection failed'
      : `${label} connection failed`;
  const heading = ok
    ? `${label} is connected.`
    : label === 'Account'
      ? 'Could not connect.'
      : `Could not connect ${label}.`;
  const script = ok
    ? 'window.setTimeout(function(){window.close();},400);'
    : "(function(){var b=document.getElementById('close');if(b)b.addEventListener('click',function(){window.close();});})();";
  const actions = ok
    ? `<a href="${escapeHtml(returnTo)}">Return to Clutch</a>`
    : `<button id="close" type="button">Close window</button><a href="${escapeHtml(returnTo)}">Return to Clutch</a>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style nonce="${escapeHtml(nonce)}">
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; background: #08090b; color: #f4f2ec; font-family: system-ui, sans-serif; text-align: center; }
  main { max-width: 360px; }
  h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.2; }
  p { margin: 0 0 18px; color: #989da6; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
  button, a { display: inline-flex; align-items: center; height: 38px; padding: 0 14px; border-radius: 10px; font: inherit; font-size: 13px; font-weight: 700; text-decoration: none; cursor: pointer; }
  a { background: #d7ff3f; color: #0c1100; }
  button { border: 1px solid rgba(255,255,255,0.2); background: transparent; color: #f4f2ec; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(heading)}</h1>
  <p>${escapeHtml(message)}</p>
  <div class="actions">${actions}</div>
</main>
<script nonce="${escapeHtml(nonce)}">${script}</script>
</body>
</html>`;
}
