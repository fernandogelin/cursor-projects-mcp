import { CursorClient, type FetchLike } from '../src/cursor.js';
import { Guardrails, type KvLike } from '../src/guardrails.js';
import type { ToolDeps } from '../src/tools.js';

export class MemoryKv implements KvLike {
  store = new Map<string, string>();
  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async list({ prefix, limit = 1000 }: { prefix: string; limit?: number }) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
    return { keys: keys.map((name) => ({ name })), list_complete: true };
  }
}

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  redirect?: RequestInit['redirect'];
  body?: unknown;
}

/** A fake Cursor API: route "METHOD /path" to a handler returning a Response. */
export function fakeFetch(routes: Record<string, (call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fn: FetchLike = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const call: Call = { method, url, redirect: init?.redirect, headers: new Headers(init?.headers), body };
    calls.push(call);
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return json(404, { error: { code: 'not_found', message: `no route ${method} ${url.pathname}` } });
    return handler(call);
  };
  return { fetch: fn, calls };
}

export function json(status: number, body: unknown, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function makeDeps(
  routes: Parameters<typeof fakeFetch>[0],
  opts: { allow?: string[]; cap?: number; now?: () => Date } = {},
) {
  const { fetch, calls } = fakeFetch(routes);
  const kv = new MemoryKv();
  const deps: ToolDeps = {
    cursor: new CursorClient({ apiBase: 'https://api.example.test', apiKey: 'test-key', fetch }),
    guardrails: new Guardrails(
      kv,
      {
        dailySendCap: opts.cap ?? 20,
        maxTextLength: 100,
        timeZone: 'America/Los_Angeles',
        allowedProjectIds: new Set(opts.allow ?? ['bc-allowed']),
      },
      opts.now,
    ),
    userId: 'owner',
    maxStreamSeconds: 2,
  };
  return { deps, calls, kv };
}
