import { AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';
import { consentPage, escape, page } from './consent-page.js';
import type { Env } from './env.js';
import { sha256Hex } from './guardrails.js';

/**
 * Single-user sign-in for v1: the /authorize page asks for a passphrase (a Worker secret).
 * Swap this for Cloudflare Access or an upstream IdP before sharing the server.
 */

export const OWNER_USER_ID = 'owner';
export const GRANTED_SCOPES = ['mcp'];
const MAX_FAILURES_PER_HOUR = 10;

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
