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

  async downloadArtifact(agentId: string, path: string) {
    const { data } = await this.request<{ url: string; expiresAt: string }>(
      'GET', `/v1/agents/${enc(agentId)}/artifacts/download`, { query: { path } },
    );
    if (typeof data.url !== 'string' || !data.url.startsWith('https://') || !data.expiresAt) {
      throw new Error('Invalid artifact download response');
    }
    return { url: data.url, expiresAt: data.expiresAt };
  }

  async readArtifactText(agentId: string, path: string, sizeBytes?: number): Promise<string> {
    const maxBytes = 1024 * 1024;
    const tooLarge = () => new CursorApiError(413, 'artifact_too_large', 'Text reads are limited to 1 MiB.');
    if (sizeBytes !== undefined && sizeBytes > maxBytes) throw tooLarge();
    const link = await this.downloadArtifact(agentId, path);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const url = new URL(link.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !/^(agent-stores|cloud-agent-artifacts)\.s3(\.[a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)) {
        throw new CursorApiError(400, 'invalid_storage_host', 'Unexpected artifact storage origin.');
      }
      // Never forward Cursor credentials to storage or follow a redirect.
      const response = await this.#fetch(url, {
        method: 'GET', redirect: 'manual', signal: controller.signal,
      });
      if (response.status !== 200 || !response.body) {
        throw new CursorApiError(502, 'artifact_fetch_failed', 'Storage did not return a complete artifact.');
      }
      if (Number(response.headers.get('content-length')) > maxBytes) throw tooLarge();
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
      let bytes = 0;
      let text = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) throw tooLarge();
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      if (text.includes('\0')) throw new CursorApiError(415, 'binary_artifact', 'File contains binary data.');
      return text;
    } catch (err) {
      if (err instanceof CursorApiError) throw err;
      // Network errors may contain a signed URL.
      throw new CursorApiError(502, 'artifact_read_failed', 'Could not read artifact as UTF-8. Check storage access and encoding.');
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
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
