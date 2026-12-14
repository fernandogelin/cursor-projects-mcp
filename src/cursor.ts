/**
 * Minimal client for the Cursor Cloud Agents API (v1, public beta).
 * Field names follow the docs at the time of writing; unknown fields are passed through
 * untouched and missing ones are tolerated ("pin to the fields we use, fail soft").
 */

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface Project {
  id: string;
  name?: string;
  status?: string;
  coordinatorAgentId?: string;
  appearance?: unknown;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
}

export interface ProjectChat {
  id: string;
  projectId?: string;
  conversationKey?: string;
  name?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
}

export interface Agent {
  id: string;
  name?: string;
  status?: string;
  repos?: unknown;
  latestRunId?: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface Run {
  id: string;
  agentId?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  durationMs?: number;
  result?: unknown;
  git?: { branches?: Array<{ repoUrl?: string; branch?: string; prUrl?: string }> };
}

export interface Artifact {
  path: string;
  sizeBytes?: number;
  updatedAt?: string;
}

export type SteerResult = { delivery: 'steered'; runId?: string } | { delivery: 'queued' };

/** An error answer from the API, or a transport failure. Never carries the API key. */
export class CursorApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'CursorApiError';
  }
}

export interface CursorClientOptions {
  apiBase: string;
  apiKey: string;
  fetch?: FetchLike;
}

type Query = Record<string, string | number | boolean | undefined>;

export class CursorClient {
  readonly #base: string;
  readonly #apiKey: string;
  readonly #fetch: FetchLike;

  constructor(opts: CursorClientOptions) {
    this.#base = opts.apiBase.replace(/\/+$/, '');
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  url(path: string, query?: Query): URL {
    const url = new URL(this.#base + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url;
  }

  headers(extra?: Record<string, string>): Headers {
    const h = new Headers(extra);
    h.set('Authorization', `Bearer ${this.#apiKey}`);
    if (!h.has('Accept')) h.set('Accept', 'application/json');
    return h;
  }

  async request<T>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<{ status: number; data: T }> {
    const init: RequestInit = { method, headers: this.headers() };
    if (opts.body !== undefined) {
      (init.headers as Headers).set('Content-Type', 'application/json');
      init.body = JSON.stringify(opts.body);
    }
    let res: Response;
    try {
      res = await this.#fetch(this.url(path, opts.query), init);
    } catch (err) {
      throw new CursorApiError(0, 'network_error', `Could not reach the Cloud Agents API: ${(err as Error).message}`);
    }
    if (!res.ok) throw await toApiError(res);
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : {}) as T };
  }

  /** Raw fetch for the SSE stream; caller owns the body. */
  async openStream(path: string, query: Query, signal: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await this.#fetch(this.url(path, query), {
        method: 'GET',
        headers: this.headers({ Accept: 'text/event-stream' }),
        signal,
      });
    } catch (err) {
      throw new CursorApiError(0, 'network_error', `Could not open the agent stream: ${(err as Error).message}`);
    }
    if (!res.ok) throw await toApiError(res);
    return res;
  }

  listProjects(q: { limit?: number; cursor?: string; includeArchived?: boolean }) {
    return this.request<Page<Project>>('GET', '/v1/projects', { query: q }).then((r) => r.data);
  }

  getProject(projectId: string) {
    return this.request<Project>('GET', `/v1/projects/${enc(projectId)}`).then((r) => r.data);
  }

  listProjectChats(projectId: string, q: { limit?: number; cursor?: string }) {
    return this.request<Page<ProjectChat>>('GET', `/v1/projects/${enc(projectId)}/chats`, { query: q }).then((r) => r.data);
  }

  getProjectChat(projectId: string, chatId: string) {
    return this.request<ProjectChat>('GET', `/v1/projects/${enc(projectId)}/chats/${enc(chatId)}`).then((r) => r.data);
  }

  sendProjectChat(projectId: string, conversationKey: string, text: string) {
    return this.request<{ chat: ProjectChat; run: Run }>('POST', `/v1/projects/${enc(projectId)}/chats`, {
      body: { conversationKey, prompt: { text } },
    });
  }

  listProjectAgents(projectId: string, q: { limit?: number; cursor?: string }) {
    return this.request<Page<Agent>>('GET', `/v1/projects/${enc(projectId)}/agents`, { query: q }).then((r) => r.data);
  }

  listRuns(agentId: string, q: { limit?: number; cursor?: string }) {
    return this.request<Page<Run>>('GET', `/v1/agents/${enc(agentId)}/runs`, { query: q }).then((r) => r.data);
  }

  getRun(agentId: string, runId: string) {
    return this.request<Run>('GET', `/v1/agents/${enc(agentId)}/runs/${enc(runId)}`).then((r) => r.data);
  }

  listArtifacts(agentId: string) {
    return this.request<Page<Artifact>>('GET', `/v1/agents/${enc(agentId)}/artifacts`).then((r) => r.data);
  }

  /** Start a new run (follow-up). Fails with 409 agent_busy while a run is active. */
  createRun(agentId: string, text: string, mode?: 'agent' | 'plan') {
    const body: Record<string, unknown> = { prompt: { text } };
    if (mode) body.mode = mode;
    return this.request<{ run: Run }>('POST', `/v1/agents/${enc(agentId)}/runs`, { body });
  }

  /** Steer the active run. The body may hold only prompt and delivery. */
  steer(agentId: string, text: string) {
    return this.request<SteerResult>('POST', `/v1/agents/${enc(agentId)}/runs`, {
      body: { prompt: { text }, delivery: 'steer' },
    });
  }
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

async function toApiError(res: Response): Promise<CursorApiError> {
  let code = `http_${res.status}`;
  let message = res.statusText || 'Request failed';
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body?.error?.code) code = body.error.code;
    if (body?.error?.message) message = body.error.message;
  } catch {
    // Non-JSON error body; keep the defaults.
  }
  const retry = res.headers.get('Retry-After');
  const retryAfter = retry !== null && /^\d+$/.test(retry) ? Number(retry) : undefined;
  return new CursorApiError(res.status, code, message, retryAfter);
}
