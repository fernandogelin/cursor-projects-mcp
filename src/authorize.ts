import { AuthorizationError, CimdFetchError, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import type { Env } from './env.js';
import { sha256Hex } from './guardrails.js';

/**
 * Single-user sign-in for v1: the /authorize page asks for a passphrase (a Worker secret).
 * Swap this for Cloudflare Access or an upstream IdP before sharing the server.
 */

export const OWNER_USER_ID = 'owner';
export const GRANTED_SCOPES = ['mcp'];
const MAX_FAILURES_PER_HOUR = 10;

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers?: Headers): Response {
  const h = headers ?? new Headers();
  h.set('Content-Type', 'text/html; charset=utf-8');
  h.set('Cache-Control', 'no-store');
  h.set('X-Frame-Options', 'DENY');
  h.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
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
  );
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0 && x.length === y.length;
}

function failureKey(now = new Date()): string {
  return `authfail:${now.toISOString().slice(0, 13)}`; // per UTC hour
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  if (!env.AUTHORIZE_PASSPHRASE) {
    return page('Not configured', '<p>AUTHORIZE_PASSPHRASE is not set on this Worker.</p>', 500);
  }
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === 'GET') {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return consentPage(details, consent.handle, consent.headers);
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

    const form = await request.formData();
    const handle = String(form.get('handle') ?? '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const failures = Number.parseInt((await env.STATE_KV.get(failureKey())) ?? '0', 10) || 0;
    if (failures >= MAX_FAILURES_PER_HOUR) {
      return page('Too many attempts', '<p>Too many wrong passphrases this hour. Try again later.</p>', 429);
    }
    if (!(await safeEqual(String(form.get('passphrase') ?? ''), env.AUTHORIZE_PASSPHRASE))) {
      await env.STATE_KV.put(failureKey(), String(failures + 1), { expirationTtl: 2 * 60 * 60 });
      return page('Wrong passphrase', '<p>Wrong passphrase. Go back and try again.</p>', 401);
    }

    const approved = await oauth.approveConsent(request, handle, { scope: GRANTED_SCOPES });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: OWNER_USER_ID,
      metadata: { label: 'owner' },
      scope: approved.request.scope,
      props: { userId: OWNER_USER_ID },
    });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : 'This app could not be verified.';
      return page('Sign-in failed', `<p>${escape(message ?? 'Sign-in failed.')}</p>`, 400);
    }
    throw error;
  }
}
