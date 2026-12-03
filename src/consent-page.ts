/** HTML for the sign-in page, kept apart from the OAuth library so it can be unit tested. */
import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';

export const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * CSP source for the client's redirect URI. Browsers apply `form-action` to the redirect that
 * follows a form post too, so the consent page must allow it or Allow silently does nothing.
 */
export function formActionSource(redirectUri: string): string | undefined {
  try {
    const url = new URL(redirectUri);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
    return /^[a-z][a-z0-9+.-]*:$/i.test(url.protocol) ? url.protocol : undefined;
  } catch {
    return undefined;
  }
}

export function page(title: string, body: string, status = 200, headers?: Headers, formTargets: string[] = []): Response {
  const h = headers ?? new Headers();
  h.set('Content-Type', 'text/html; charset=utf-8');
  h.set('Cache-Control', 'no-store');
  h.set('X-Frame-Options', 'DENY');
  const formAction = ["'self'", ...formTargets].join(' ');
  h.set('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}input{font:inherit;padding:.4rem;width:100%;box-sizing:border-box}button{font:inherit;padding:.4rem 1rem;margin-right:.5rem}.warn{background:#fff3cd;padding:.5rem;border-radius:4px}</style>
</head><body>${body}</body></html>`;
  return new Response(html, { status, headers: h });
}

export function consentPage(details: ConsentDescription, handle: string, headers: Headers): Response {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : 'This app registered itself; its name is not verified.';
  return page(
    `Authorize ${details.clientName}`,
    `<h1>Allow ${name} to use your Cursor coordinators?</h1>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>' : ''}
<p>It will be able to read your Cursor Projects and agents, and send instructions to allowlisted Project coordinators.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<label>Passphrase<br><input type="password" name="passphrase" autocomplete="current-password" required></label>
<p><button name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button></p>
</form>`,
    200,
    headers,
    [formActionSource(details.redirectUri)].filter((v): v is string => Boolean(v)),
  );
}
