import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { handleAuthorize } from './authorize.js';
import type { Env } from './env.js';
import { mcpApiHandler, SERVER_NAME } from './server.js';

/**
 * One Worker that is both the OAuth authorization server (for Claude's connector) and the
 * MCP resource at /mcp. OAuthProvider answers discovery, registration and token requests,
 * returns 401 with a resource_metadata pointer for /mcp without a valid token, and passes
 * the grant's props to the MCP handler.
 */

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return handleAuthorize(request, env);
    if (url.pathname === '/') {
      return new Response(`${SERVER_NAME}: MCP endpoint at /mcp`, { headers: { 'Content-Type': 'text/plain' } });
    }
    return new Response('Not found', { status: 404 });
  },
};

function buildProvider(publicUrl: string): OAuthProvider<Env> {
  const origin = publicUrl.replace(/\/+$/, '');
  return new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: mcpApiHandler,
    defaultHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    scopesSupported: ['mcp', 'offline_access'],
    requiredScopes: ['mcp'],
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      resource_name: 'Cursor coordinators',
    },
    // Claude's connector supports both Dynamic Client Registration and Client ID Metadata Documents.
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60,
  });
}

let provider: OAuthProvider<Env> | undefined;
let providerOrigin: string | undefined;

export default {
  fetch(request: Request, env: Env & { PUBLIC_URL?: string }, ctx: ExecutionContext): Promise<Response> {
    // PUBLIC_URL pins the OAuth resource/issuer. Without it, use the hostname Cloudflare routed to us.
    const origin = (env.PUBLIC_URL || new URL(request.url).origin).replace(/\/+$/, '');
    if (!provider || providerOrigin !== origin) {
      provider = buildProvider(origin);
      providerOrigin = origin;
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env & { PUBLIC_URL?: string }>;
