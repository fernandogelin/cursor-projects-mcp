import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

/** Configuration shared by the Worker and local Node.js entry point. */
export interface ConfigEnv {
  CURSOR_API_BASE?: string;
  DAILY_SEND_CAP?: string;
  MAX_TEXT_LENGTH?: string;
  CAP_TIME_ZONE?: string;

  // Secrets
  CURSOR_API_KEY?: string;
  ALLOWED_PROJECT_IDS?: string;
  /** Explicit readable Project IDs; when unset, use concrete allowlist IDs. */
  REGISTERED_PROJECT_IDS?: string;
}

export interface Env extends ConfigEnv {
  OAUTH_KV: KVNamespace;
  STATE_KV: KVNamespace;
  /** Injected by OAuthProvider for the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;
  AUTHORIZE_PASSPHRASE?: string;
}

/** What completeAuthorization() stores in the grant and tools read back. */
export interface GrantProps extends Record<string, unknown> {
  userId: string;
}

export interface Config {
  apiBase: string;
  apiKey: string;
  dailySendCap: number;
  maxTextLength: number;
  capTimeZone: string;
  allowedProjectIds: Set<string>;
  registeredProjectIds: string[];
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function parseAllowlist(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function loadConfig(env: ConfigEnv): Config {
  if (!env.CURSOR_API_KEY) {
    throw new Error('CURSOR_API_KEY is not set. Configure it in the local environment or with wrangler secret put CURSOR_API_KEY.');
  }
  return {
    apiBase: (env.CURSOR_API_BASE || 'https://api.cursor.com').replace(/\/+$/, ''),
    apiKey: env.CURSOR_API_KEY,
    dailySendCap: positiveInt(env.DAILY_SEND_CAP, 20),
    maxTextLength: positiveInt(env.MAX_TEXT_LENGTH, 4000),
    capTimeZone: env.CAP_TIME_ZONE || 'America/Los_Angeles',
    allowedProjectIds: parseAllowlist(env.ALLOWED_PROJECT_IDS),
    registeredProjectIds: [...parseAllowlist(env.REGISTERED_PROJECT_IDS ?? env.ALLOWED_PROJECT_IDS)].filter((id) => id !== '*'),
  };
}
