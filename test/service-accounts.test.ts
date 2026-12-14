import { describe, expect, it } from 'vitest';
import { loadConfig, type Env } from '../src/env.js';
import { runTool, tools } from '../src/tools.js';
import { json, makeDeps } from './helpers.js';

const call = (name: string, args: Record<string, unknown>, deps: ReturnType<typeof makeDeps>['deps']) =>
  runTool(tools.find((t) => t.name === name)!, args, deps);
const text = (r: Awaited<ReturnType<typeof call>>) => (r.content[0] as { text: string }).text;
const parsed = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(text(r));
const project = { id: 'bc-allowed', name: 'Shared Project', status: 'ACTIVE' };
const chat = { id: 'bc-chat', projectId: project.id, conversationKey: 'planning', status: 'ACTIVE' };
const args = { projectId: project.id, conversationKey: 'planning', text: 'Plan this work' };

describe('shared Project discovery', () => {
  it('defaults the registry to concrete allowlist IDs without making * discover everything', () => {
    const config = (allowed?: string, registered?: string) => loadConfig({
      CURSOR_API_KEY: 'fake', ALLOWED_PROJECT_IDS: allowed, REGISTERED_PROJECT_IDS: registered,
    } as Env);
    expect(config('*, bc-a bc-b').registeredProjectIds).toEqual(['bc-a', 'bc-b']);
    expect(config('*').registeredProjectIds).toEqual([]);
    expect(config('bc-a', '').registeredProjectIds).toEqual([]);
    expect(config('bc-a', 'bc-b').registeredProjectIds).toEqual(['bc-b']);
    expect([...config('bc-a', 'bc-b').allowedProjectIds]).toEqual(['bc-a']);
  });

  it('finds human-owned shared Projects even when the Cursor list is empty', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects': () => json(200, { items: [] }),
      'GET /v1/projects/bc-allowed': () => json(200, project),
    });
    deps.registeredProjectIds = [project.id];
    const out = parsed(await call('list_projects', {}, deps));
    expect(out.projects).toEqual([expect.objectContaining({ id: project.id, source: 'registered' })]);
    expect(out.projects[0].coordinatorAgentId).toBeUndefined();
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('deduplicates current-page results and paginates the registry separately', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects': () => json(200, { items: [{ ...project, coordinatorAgentId: 'bc-own' }], nextCursor: 'api-next' }),
      'GET /v1/projects/bc-allowed': () => json(200, project),
      'GET /v1/projects/bc-z': () => json(200, { id: 'bc-z', status: 'ACTIVE' }),
    });
    deps.registeredProjectIds = ['bc-z', project.id, project.id];
    const first = parsed(await call('list_projects', { limit: 1 }, deps));
    expect(first.projects).toHaveLength(1);
    expect(first.projects[0].coordinatorAgentId).toBe('bc-own');
    expect(first.nextCursor).toBe('api-next');
    expect(first.registeredNextCursor).toBe(project.id);
    const second = parsed(await call('list_projects', { source: 'registered', cursor: first.registeredNextCursor }, deps));
    expect(second.projects.map((p: { id: string }) => p.id)).toEqual(['bc-z']);
    expect(calls.filter((c) => c.url.pathname === '/v1/projects')).toHaveLength(1);
  });

  it('reports inaccessible registry entries, excludes archives and exposes rate limits', async () => {
    const { deps } = makeDeps({
      'GET /v1/projects/bc-archived': () => json(200, { id: 'bc-archived', status: 'ARCHIVED' }),
      'GET /v1/projects/bc-denied': () => json(404, { error: { code: 'project_not_found' } }),
      'GET /v1/projects/bc-rate': () => json(429, { error: { code: 'rate_limit_exceeded' } }),
    });
    deps.registeredProjectIds = ['bc-archived', 'bc-denied'];
    const out = parsed(await call('list_projects', { source: 'registered', includeArchived: false }, deps));
    expect(out.projects).toEqual([]);
    expect(out.registeredErrors).toEqual([{ projectId: 'bc-denied', status: 404, code: 'project_not_found' }]);
    deps.registeredProjectIds.push('bc-rate');
    expect((await call('list_projects', { source: 'registered' }, deps)).isError).toBe(true);
  });
});

describe('service account chats', () => {
  it('lists and reads a chat, with independent pagination and encoded path segments', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects/bc-allowed/chats': () => json(200, { items: [chat], nextCursor: 'c2' }),
      'GET /v1/projects/bc-allowed/chats/bc-chat': () => json(200, chat),
      'GET /v1/agents/bc-chat/stream': () => new Response('id: e1\nevent: assistant\ndata: {"text":"hello"}\n\n'),
    });
    const listed = parsed(await call('list_project_chats', { projectId: project.id, limit: 3, cursor: 'c1' }, deps));
    expect(listed.chats).toEqual([chat]);
    expect(listed.nextCursor).toBe('c2');
    expect(calls[0]!.url.searchParams.get('cursor')).toBe('c1');
    expect(parsed(await call('get_project_chat', { projectId: project.id, chatId: chat.id }, deps)).chat).toEqual(chat);
    const streamed = parsed(await call('read_project_chat_messages', { projectId: project.id, chatId: chat.id, sinceEventId: 'e0' }, deps));
    expect(streamed.events).toEqual([{ id: 'e1', type: 'assistant', text: 'hello' }]);
    expect(calls.at(-1)!.url.searchParams.get('lastEventId')).toBe('e0');
  });

  it('reads the owner coordinator when permitted but never falls back to it for writes', async () => {
    const { deps, calls } = makeDeps({
      'GET /v1/projects/bc-allowed': () => json(200, project),
      'GET /v1/agents/bc-allowed/stream': () => new Response('id: e2\nevent: assistant\ndata: {"text":"owner reply"}\n\n'),
    });
    expect(parsed(await call('read_coordinator_messages', { projectId: project.id }, deps))).toMatchObject({
      coordinatorAgentId: project.id, coordinatorSource: 'owner',
    });
    expect((await call('send_to_coordinator', { projectId: project.id, text: args.text }, deps)).isError).toBe(true);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('starts or continues a chat using the stable key and audits only the text hash', async () => {
    const { deps, calls } = makeDeps({
      'POST /v1/projects/bc-allowed/chats': () => json(201, { chat, run: { id: 'run-1' } }),
    }, { cap: 2 });
    const first = parsed(await call('send_to_project_chat', args, deps));
    expect(first).toMatchObject({ sent: true, chat, run: { id: 'run-1' }, sentToday: 1 });
    expect(calls[0]!.body).toEqual({ prompt: { text: args.text }, conversationKey: 'planning' });
    expect((await call('send_to_project_chat', { ...args, text: 'Follow up' }, deps)).isError).toBeUndefined();
    expect(calls[1]!.body).toEqual({ prompt: { text: 'Follow up' }, conversationKey: 'planning' });
    const log = await deps.guardrails.listAudit(2);
    expect(log[0]).toMatchObject({ action: 'send_project_chat', projectId: project.id, chatId: chat.id, outcome: 'sent' });
    expect(JSON.stringify(log)).not.toContain(args.text);
    expect((await call('send_to_project_chat', args, deps)).isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('enforces allowlist and text limit before calling Cursor; registration does not grant writes', async () => {
    const { deps, calls } = makeDeps({}, { allow: ['bc-other'] });
    deps.registeredProjectIds = [project.id];
    expect(text(await call('send_to_project_chat', args, deps))).toMatch(/allowlist/);
    const permitted = makeDeps({});
    expect(text(await call('send_to_project_chat', { ...args, text: 'x'.repeat(101) }, permitted.deps))).toMatch(/limit/);
    expect(calls).toHaveLength(0);
    expect(permitted.calls).toHaveLength(0);
  });

  it('does not retry an ambiguous failure or count rejected sends', async () => {
    const { deps, calls } = makeDeps({
      'POST /v1/projects/bc-allowed/chats': () => json(500, { error: { code: 'upstream_error' } }),
    });
    expect(text(await call('send_to_project_chat', args, deps))).toMatch(/may or may not have been delivered/);
    expect(calls).toHaveLength(1);
    expect(await deps.guardrails.sentToday()).toBe(0);
    expect((await deps.guardrails.listAudit(1))[0]).toMatchObject({ outcome: 'error', action: 'send_project_chat' });
  });
});
