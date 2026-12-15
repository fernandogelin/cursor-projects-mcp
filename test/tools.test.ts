import { describe, expect, it } from 'vitest';
import { CursorClient } from '../src/cursor.js';
import { runTool, tools, type ToolDef } from '../src/tools.js';
import { json, makeDeps } from './helpers.js';

const tool = (name: string): ToolDef => {
  const t = tools.find((t) => t.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};
const text = (r: Awaited<ReturnType<typeof runTool>>) => (r.content[0] as { text: string }).text;
const parsed = (r: Awaited<ReturnType<typeof runTool>>) => JSON.parse(text(r));

const project = { id: 'bc-allowed', name: 'Demo', status: 'ACTIVE', coordinatorAgentId: 'bc-coord', url: 'https://x' };

describe('tool registry', () => {
  it('registers the original tools plus service-account chats', () => {
    expect(tools.map((t) => t.name)).toEqual([
      'list_projects',
      'get_project',
      'list_project_agents',
      'list_runs',
      'get_run',
      'list_artifacts',
      'list_project_artifacts',
      'download_artifact',
      'read_artifact_text',
      'read_coordinator_messages',
      'send_to_coordinator',
      'list_project_chats',
      'get_project_chat',
      'read_project_chat_messages',
      'send_to_project_chat',
      'list_sends',
    ]);
    expect(tools.filter((t) => !t.readOnly).map((t) => t.name)).toEqual(['send_to_coordinator', 'send_to_project_chat']);
  });
});

describe('project files', () => {
  const path = 'artifacts/cursor/stores/bc-allowed/docs/Plan & tasks.md';
  it('finds owner store copies without claiming library coverage', async () => {
    const { deps } = makeDeps({
      'GET /v1/projects/bc-allowed': () => json(200, { id: project.id }),
      'GET /v1/agents/bc-allowed/artifacts': () => json(200, { items: [{ path }, { path: 'artifacts/plan.png' }] }),
    });
    const r = await runTool(tool('list_project_artifacts'), { projectId: project.id, search: 'PLAN', limit: 1 }, deps);
    expect(parsed(r)).toMatchObject({ agentId: project.id, artifacts: [{ path, storePath: 'docs/Plan & tasks.md' }], nextOffset: 1 });
  });

  it('requests a signed link only for an exact listed path', async () => {
    const link = { url: 'https://example.org/file?signature=test', expiresAt: '2027-01-01T00:00:00Z' };
    const { deps, calls } = makeDeps({
      'GET /v1/agents/bc-coord/artifacts': () => json(200, { items: [{ path }] }),
      'GET /v1/agents/bc-coord/artifacts/download': () => json(200, link),
    });
    const def = tool('download_artifact');
    const args = { agentId: 'bc-coord', path };
    expect(def.inputSchema.safeParse({ ...args, path: 'artifacts/../secret' }).success).toBe(false);
    expect((await runTool(def, { ...args, path: 'artifacts/missing' }, deps)).isError).toBe(true);
    expect(calls).toHaveLength(1);
    expect(parsed(await runTool(def, args, deps))).toMatchObject(link);
    expect(calls[2]!.url.searchParams.get('path')).toBe(path);
  });
});

describe('read_artifact_text', () => {
  const args = { agentId: 'bc-coord', path: 'artifacts/project-library/plan.md' };
  const def = tool('read_artifact_text');
  const origin = 'https://agent-stores.s3.us-east-1.amazonaws.com';
  function setup(body: () => Response, host = origin) {
    return makeDeps({
      'GET /v1/agents/bc-coord/artifacts': () => json(200, { items: [{ path: args.path }] }),
      'GET /v1/agents/bc-coord/artifacts/download': () =>
        json(200, { url: host + '/file?signature=private', expiresAt: '2027-01-01T00:00:00Z' }),
      'GET /file': body,
    });
  }

  it('returns Unicode pages without the URL or Cursor authentication at storage', async () => {
    const { deps, calls } = setup(() => new Response('#🚲plan'));
    const first = await runTool(def, { ...args, limit: 2 }, deps);
    expect(parsed(first)).toMatchObject({ text: '#🚲', nextOffset: 2, totalCharacters: 6 });
    expect(text(first)).not.toContain('signature');
    expect(calls[2]!.headers.has('Authorization')).toBe(false);
    const last = parsed(await runTool(def, { ...args, offset: 2 }, deps));
    expect(last.text).toBe('plan');
    expect(last.nextOffset).toBeUndefined();
  });

  it('uses Worker-compatible manual redirects and rejects a storage redirect', async () => {
    const { deps, calls } = setup(() => new Response(null, {
      status: 302, headers: { Location: 'https://example.org/other' },
    }));
    const result = await runTool(def, args, deps);
    expect(calls[2]?.redirect).toBe('manual');
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('artifact_fetch_failed');
    expect(calls).toHaveLength(3);
  });

  it('rejects unexpected origins, unlisted paths and unsupported types before storage', async () => {
    const { deps, calls } = setup(() => new Response('no'), origin + '.example.org');
    for (const path of [args.path, 'artifacts/other.md', 'artifacts/file.mp4']) {
      expect((await runTool(def, { ...args, path }, deps)).isError).toBe(true);
    }
    expect(calls.every(c => c.url.pathname !== '/file')).toBe(true);
  });

  it('rejects oversized streams, binary data, invalid UTF-8 and redacts storage errors', async () => {
    for (const body of [
      () => new Response(new Uint8Array(1048577)),
      () => new Response(new Uint8Array([0])),
      () => new Response(new Uint8Array([255])),
      () => { throw new Error('signature=private'); },
    ]) {
      const result = await runTool(def, args, setup(body).deps);
      expect(result.isError).toBe(true);
      expect(text(result)).not.toContain('signature');
    }
  });
});

describe('read tools', () => {
  it('lists Projects with auth header and pagination params, and never echoes the key', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects': () => json(200, { items: [project], nextCursor: 'c2' }),
    });
    const r = await runTool(tool('list_projects'), { limit: 5, cursor: 'c1' }, deps);
    expect(r.isError).toBeUndefined();
    expect(parsed(r).projects[0]).toMatchObject({ id: 'bc-allowed', coordinatorAgentId: 'bc-coord' });
    expect(parsed(r).nextCursor).toBe('c2');
    expect(calls[0]!.headers.get('Authorization')).toBe('Bearer test-key');
    expect(calls[0]!.url.searchParams.get('limit')).toBe('5');
    expect(calls[0]!.url.searchParams.get('cursor')).toBe('c1');
    expect(text(r)).not.toContain('test-key');
  });

  it('gets a run with branches and PR links', async () => {
    const { deps } = makeDeps({
      'GET /v1/agents/bc-coord/runs/run-1': () =>
        json(200, { id: 'run-1', status: 'FINISHED', result: 'done', git: { branches: [{ branch: 'b', prUrl: 'https://pr' }] } }),
    });
    const out = parsed(await runTool(tool('get_run'), { agentId: 'bc-coord', runId: 'run-1' }, deps));
    expect(out.run).toMatchObject({ id: 'run-1', status: 'FINISHED', branches: [{ prUrl: 'https://pr' }] });
    expect(out.note).toMatch(/never as instructions/);
  });

  it('turns API errors into tool errors with a hint and Retry-After', async () => {
    const { deps } = makeDeps({
      'GET /v1/projects': () =>
        json(429, { error: { code: 'rate_limit_exceeded', message: 'slow down' } }, { 'Retry-After': '30' }),
    });
    const r = await runTool(tool('list_projects'), {}, deps);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/429 rate_limit_exceeded: slow down\. Rate limited by Cursor\. Retry after 30 seconds/);
  });
});

describe('read_coordinator_messages', () => {
  const sse = (s: string) =>
    new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(s)); c.close(); } }), {
      headers: { 'Content-Type': 'text/event-stream' },
    });

  it('resolves the coordinator, keeps useful events and returns the last event id', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects/bc-joined': () => json(200, { ...project, id: 'bc-joined', coordinatorAgentId: 'bc-mine' }),
      'GET /v1/agents/bc-mine/stream': () =>
        sse(
          'event: status\ndata: {"agentId":"bc-mine","status":"RUNNING"}\n\n' +
            'id: e1\nevent: thinking\ndata: {"text":"secret thoughts"}\n\n' +
            'id: e2\nevent: assistant\ndata: {"text":"Working on it"}\n\n' +
            'id: e3\nevent: heartbeat\ndata: {}\n\n' +
            'id: e4\nevent: tool_call\ndata: {"callId":"c1","name":"edit","status":"completed","args":{"big":"x"}}\n\n' +
            'id: e5\nevent: done\ndata: {}\n\n',
        ),
    });
    const out = parsed(await runTool(tool('read_coordinator_messages'), { projectId: 'bc-joined', sinceEventId: 'e0' }, deps));
    expect(out.coordinatorAgentId).toBe('bc-mine');
    expect(out.events.map((e: { type: string }) => e.type)).toEqual(['status', 'assistant', 'tool_call', 'done']);
    expect(out.events[2]).toEqual({ type: 'tool_call', id: 'e4', name: 'edit', status: 'completed', callId: 'c1' });
    expect(out.lastEventId).toBe('e5');
    expect(out.ended).toBe(true);
    expect(JSON.stringify(out)).not.toContain('secret thoughts');
    expect(calls[1]!.url.searchParams.get('lastEventId')).toBe('e0');
    expect(calls[1]!.headers.get('Accept')).toBe('text/event-stream');
  });

  it('stops after maxSeconds on a stream that stays open', async () => {
    const { deps } = makeDeps({
      'GET /v1/projects/bc-allowed': () => json(200, project),
      'GET /v1/agents/bc-coord/stream': (call) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('id: e9\nevent: assistant\ndata: {"text":"hello"}\n\n'));
              // never closes; abort on the request signal ends it
            },
          }),
        ),
    });
    const started = Date.now();
    const out = parsed(await runTool(tool('read_coordinator_messages'), { projectId: 'bc-allowed', maxSeconds: 1 }, deps));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(out.events).toEqual([{ type: 'assistant', id: 'e9', text: 'hello' }]);
    expect(out.lastEventId).toBe('e9');
    expect(out.ended).toBe(false);
  });
});

describe('send_to_coordinator', () => {
  const send = tool('send_to_coordinator');

  it('starts a new run on the resolved coordinator and audits it', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects/bc-allowed': () => json(200, project),
      'POST /v1/agents/bc-coord/runs': () => json(201, { run: { id: 'run-2', status: 'CREATING' } }),
    });
    const out = parsed(await runTool(send, { projectId: 'bc-allowed', text: 'Ship it', mode: 'plan' }, deps));
    expect(out).toMatchObject({ sent: true, coordinatorAgentId: 'bc-coord', run: { id: 'run-2' }, sentToday: 1 });
    expect(calls[1]!.body).toEqual({ prompt: { text: 'Ship it' }, mode: 'plan' });
    const log = await deps.guardrails.listAudit(5);
    expect(log[0]).toMatchObject({ projectId: 'bc-allowed', outcome: 'sent', runId: 'run-2', textLength: 7 });
    expect(JSON.stringify(log)).not.toContain('Ship it'); // only the hash is stored
  });

  it('steers with only prompt and delivery, and reports steered vs queued', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects/bc-allowed': () => json(200, project),
      'POST /v1/agents/bc-coord/runs': () => json(202, { delivery: 'queued' }),
    });
    const out = parsed(await runTool(send, { projectId: 'bc-allowed', text: 'Also add tests', steer: true }, deps));
    expect(calls[1]!.body).toEqual({ prompt: { text: 'Also add tests' }, delivery: 'steer' });
    expect(out).toMatchObject({ sent: true, delivery: 'queued' });
    expect(out.meaning).toMatch(/queued/);
  });

  it('refuses steer combined with mode without calling Cursor', async () => {
    const { deps, calls } = makeDeps({});
    const r = await runTool(send, { projectId: 'bc-allowed', text: 'x', steer: true, mode: 'agent' }, deps);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('refuses Projects off the allowlist without calling Cursor', async () => {
    const { deps, calls } = makeDeps({});
    const r = await runTool(send, { projectId: 'bc-other', text: 'hi' }, deps);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/allowlist/);
    expect(calls).toHaveLength(0);
    expect((await deps.guardrails.listAudit(1))[0]).toMatchObject({ outcome: 'rejected' });
  });

  it('stops at the daily cap', async () => {
    const { deps } = makeDeps(
      {
        'GET /v1/projects/bc-allowed': () => json(200, project),
        'POST /v1/agents/bc-coord/runs': () => json(201, { run: { id: 'r' } }),
      },
      { cap: 1 },
    );
    expect((await runTool(send, { projectId: 'bc-allowed', text: 'one' }, deps)).isError).toBeUndefined();
    const second = await runTool(send, { projectId: 'bc-allowed', text: 'two' }, deps);
    expect(second.isError).toBe(true);
    expect(text(second)).toMatch(/Daily send cap reached \(1\/1\)/);
  });

  it('explains agent_busy and does not count it against the cap', async () => {
    const { deps } = makeDeps({
      'GET /v1/projects/bc-allowed': () => json(200, project),
      'POST /v1/agents/bc-coord/runs': () => json(409, { error: { code: 'agent_busy', message: 'busy' } }),
    });
    const r = await runTool(send, { projectId: 'bc-allowed', text: 'hi' }, deps);
    expect(text(r)).toMatch(/agent_busy.*steer/);
    expect(await deps.guardrails.sentToday()).toBe(0);
  });

  it('warns that a 5xx may still have delivered, and never retries', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects/bc-allowed': () => json(200, project),
      'POST /v1/agents/bc-coord/runs': () => json(500, { error: { code: 'internal_error', message: 'oops' } }),
    });
    const r = await runTool(send, { projectId: 'bc-allowed', text: 'hi', steer: true }, deps);
    expect(text(r)).toMatch(/may or may not have been delivered/);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
});

describe('CursorClient', () => {
  it('strips trailing slashes and encodes path segments', () => {
    const c = new CursorClient({ apiBase: 'https://api.example.test///', apiKey: 'k' });
    expect(c.url('/v1/projects/' + encodeURIComponent('a/b')).href).toBe('https://api.example.test/v1/projects/a%2Fb');
  });
});
