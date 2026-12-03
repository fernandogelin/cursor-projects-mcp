import { describe, expect, it } from 'vitest';
import { consentPage, formActionSource } from '../src/consent-page.js';

const details = {
  clientId: 'c1',
  clientName: 'Claude',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  redirectHost: 'claude.ai',
  redirectIsLoopback: false,
  scope: ['mcp'],
};

describe('consent page', () => {
  it('lets the form redirect to the client, since form-action covers the post-submit redirect', () => {
    const csp = consentPage(details, 'h', new Headers()).headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("form-action 'self' https://claude.ai;");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('turns redirect URIs into CSP sources', () => {
    expect(formActionSource('https://claude.ai/api/mcp/auth_callback')).toBe('https://claude.ai');
    expect(formActionSource('http://127.0.0.1:33418/callback')).toBe('http://127.0.0.1:33418');
    expect(formActionSource('cursor://anysphere.cursor-mcp/oauth/callback')).toBe('cursor:');
    expect(formActionSource('not a url')).toBeUndefined();
  });
});
