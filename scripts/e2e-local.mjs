// End-to-end check against `wrangler dev` with a fake Cursor API.
// Runs the real OAuth flow (register, authorize with passphrase, PKCE token exchange)
// and real MCP calls over Streamable HTTP. Usage: npm run e2e
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const WORKER = 'http://127.0.0.1:8798';
const PROJECT = 'bc-11111111-1111-1111-1111-111111111111';
const SHARED = 'bc-33333333-3333-3333-3333-333333333333';
const CHAT = 'bc-44444444-4444-4444-4444-444444444444';
const COORD = 'bc-22222222-2222-2222-2222-222222222222';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

// --- fake Cursor API --------------------------------------------------------
const seen = [];
const cursor = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const path = req.url.split('?')[0];
    if (req.headers.authorization !== 'Bearer fake-user-key') return send(401, { error: { code: 'unauthorized', message: 'bad key' } });
    if (req.method === 'GET' && path === '/v1/projects')
      return send(200, { items: [{ id: PROJECT, name: 'Demo', status: 'ACTIVE', coordinatorAgentId: COORD }] });
    if (req.method === 'GET' && path === `/v1/projects/${PROJECT}`)
      return send(200, { id: PROJECT, name: 'Demo', status: 'ACTIVE', coordinatorAgentId: COORD });
    if (req.method === 'GET' && path === `/v1/projects/${SHARED}`)
      return send(200, { id: SHARED, name: 'Shared', status: 'ACTIVE' });
    if (path === `/v1/projects/${SHARED}/chats`) {
      const chat = { id: CHAT, projectId: SHARED, conversationKey: 'e2e', status: 'ACTIVE' };
      if (req.method === 'GET') return send(200, { items: [chat] });
      if (req.method === 'POST') {
        assert.deepEqual(JSON.parse(body), { conversationKey: 'e2e', prompt: { text: 'Chat prompt' } });
        return send(201, { chat, run: { id: 'run-chat', agentId: CHAT } });
      }
    }
    if (req.method === 'POST' && path === `/v1/agents/${COORD}/runs`) {
      const b = JSON.parse(body);
      if (b.delivery === 'steer') return send(202, { delivery: 'steered', runId: 'run-live' });
      return send(201, { run: { id: 'run-new', agentId: COORD, status: 'CREATING' } });
    }
    if (req.method === 'GET' && path === `/v1/agents/${COORD}/stream`) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: status\ndata: {"status":"RUNNING"}\n\n');
      res.write('id: ev-1\nevent: thinking\ndata: {"text":"hidden"}\n\n');
      res.write('id: ev-2\nevent: assistant\ndata: {"text":"Coordinator says hi"}\n\n');
      return; // stays open, like the real stream
    }
    send(404, { error: { code: 'not_found', message: path } });
  });
});
await new Promise((r) => cursor.listen(8799, '127.0.0.1', r));

// --- wrangler dev -------------------------------------------------------------
// Fresh local KV every run, so the daily cap starts at zero.
const persist = mkdtempSync(join(tmpdir(), 'ccm-e2e-'));
const dev = spawn('npx', ['wrangler', 'dev', '-c', 'scripts/wrangler.e2e.jsonc', '--port', '8798', '--ip', '127.0.0.1', '--persist-to', persist], {
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
});
let devLog = '';
dev.stdout.on('data', (d) => (devLog += d));
dev.stderr.on('data', (d) => (devLog += d));
const stop = () => {
  try {
    process.kill(-dev.pid, 'SIGTERM'); // the whole group: npx, wrangler and workerd
  } catch {}
  cursor.closeAllConnections();
  cursor.close();
};

try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(WORKER + '/')).ok) break;
    } catch {}
    if (i > 120) throw new Error('wrangler dev did not start:\n' + devLog);
    await new Promise((r) => setTimeout(r, 500));
  }

  // 1. Unauthenticated MCP request is challenged with resource metadata.
  const challenge = await fetch(WORKER + '/mcp', { method: 'POST', body: '{}' });
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate') ?? '', /resource_metadata=/);
  console.log('ok  401 challenge with resource_metadata');

  const prm = await (await fetch(WORKER + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, WORKER + '/mcp');
  const asm = await (await fetch(WORKER + '/.well-known/oauth-authorization-server')).json();
  assert.ok(asm.code_challenge_methods_supported.includes('S256'));
  console.log('ok  discovery metadata');

  // 2. Dynamic client registration, as Claude does.
  const reg = await (
    await fetch(WORKER + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'E2E Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
    })
  ).json();
  assert.ok(reg.client_id);
  console.log('ok  client registered');

  // 3. Authorize page, wrong then right passphrase.
  const verifier = randomBytes(32).toString('base64url');
  const challengeS256 = createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(WORKER + '/authorize');
  Object.entries({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri: REDIRECT,
    state: 'st-1',
    code_challenge: challengeS256,
    code_challenge_method: 'S256',
    scope: 'mcp',
    resource: WORKER + '/mcp',
  }).forEach(([k, v]) => authUrl.searchParams.set(k, v));
  const pageRes = await fetch(authUrl);
  assert.equal(pageRes.status, 200, await pageRes.clone().text());
  const html = await pageRes.text();
  assert.match(html, /E2E Claude/);
  assert.match(html, /claude\.ai/);
  // Browsers block the post-submit redirect unless form-action allows it (curl doesn't care).
  assert.match(pageRes.headers.get('content-security-policy') ?? '', new RegExp(`form-action 'self' ${new URL(REDIRECT).origin};`));
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  const cookie = pageRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const post = (passphrase) =>
    fetch(WORKER + '/authorize', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: WORKER },
      body: new URLSearchParams({ handle, passphrase, decision: 'approve' }),
    });
  assert.equal((await post('wrong')).status, 401);
  console.log('ok  wrong passphrase refused');
  const ok = await post('correct horse battery staple');
  assert.equal(ok.status, 302, await ok.clone().text());
  const back = new URL(ok.headers.get('location'));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'st-1');
  const code = back.searchParams.get('code');
  assert.ok(code);
  console.log('ok  passphrase accepted, redirected with code');

  // 4. Token exchange with PKCE (form-urlencoded, as Claude sends it).
  const tok = await (
    await fetch(WORKER + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT,
        client_id: reg.client_id,
        code_verifier: verifier,
        resource: WORKER + '/mcp',
      }),
    })
  ).json();
  assert.ok(tok.access_token, JSON.stringify(tok));
  assert.ok(tok.refresh_token);
  console.log('ok  token issued (with refresh token)');

  // 5. MCP over Streamable HTTP.
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(WORKER + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const json = res.headers.get('content-type')?.includes('text/event-stream')
      ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data: ')).pop().slice(6))
      : JSON.parse(text);
    assert.ok(!json.error, JSON.stringify(json.error));
    return json.result;
  };
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    return { isError: r.isError, text: r.content[0].text };
  };

  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '0' },
  });
  assert.equal(init.serverInfo.name, 'cursor-coordinator-mcp');
  const list = await rpc('tools/list', {});
  assert.equal(list.tools.length, 16);
  const sendTool = list.tools.find((t) => t.name === 'send_to_coordinator');
  assert.equal(sendTool.annotations.readOnlyHint, false);
  assert.equal(list.tools.find((t) => t.name === 'send_to_project_chat')?.annotations.readOnlyHint, false);
  console.log('ok  initialize + tools/list (16 tools)');

  const projects = await call('list_projects', {});
  assert.match(projects.text, new RegExp(COORD));
  const shared = JSON.parse(projects.text).projects.find((p) => p.id === SHARED);
  assert.equal(shared.source, 'registered');
  assert.equal(shared.coordinatorAgentId, undefined);

  assert.doesNotMatch(projects.text, /fake-user-key/);
  console.log('ok  list_projects through the fake API');

  const msgs = JSON.parse((await call('read_coordinator_messages', { projectId: PROJECT, maxSeconds: 2 })).text);
  assert.deepEqual(msgs.events.map((e) => e.type), ['status', 'assistant']);
  assert.equal(msgs.lastEventId, 'ev-2');
  assert.equal(msgs.timedOut, true);
  console.log('ok  read_coordinator_messages reads, filters and stops on time');

  const sent = JSON.parse((await call('send_to_coordinator', { projectId: PROJECT, text: 'Please add tests', steer: true })).text);
  assert.equal(sent.delivery, 'steered');
  const sent2 = await call('send_to_coordinator', { projectId: PROJECT, text: 'Second' });
  assert.equal(sent2.isError, undefined, sent2.text);
  const chatSend = JSON.parse((await call('send_to_project_chat', { projectId: SHARED, conversationKey: 'e2e', text: 'Chat prompt' })).text);
  assert.equal(chatSend.chat.id, CHAT);
  assert.equal(chatSend.sentToday, 3);
  const chats = JSON.parse((await call('list_project_chats', { projectId: SHARED })).text);
  assert.equal(chats.chats[0].id, CHAT);
  const capped = await call('send_to_coordinator', { projectId: PROJECT, text: 'Third' });
  assert.equal(capped.isError, true);
  assert.match(capped.text, /Daily send cap reached \(3\/3\)/);
  const denied = await call('send_to_coordinator', { projectId: 'bc-not-allowed', text: 'x' });
  assert.match(denied.text, /allowlist/);
  console.log('ok  send_to_coordinator: steer, new run, daily cap, allowlist');

  const sends = JSON.parse((await call('list_sends', { limit: 10 })).text);
  assert.equal(sends.sentToday, 3);
  assert.equal(sends.sends.length, 5);
  console.log('ok  list_sends audit log');

  const steerBody = seen.find((s) => s.method === 'POST' && JSON.parse(s.body).delivery === 'steer');
  assert.deepEqual(JSON.parse(steerBody.body), { prompt: { text: 'Please add tests' }, delivery: 'steer' });

  // 6. A bad token is refused.
  const bad = await fetch(WORKER + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer nope' }, body: '{}' });
  assert.equal(bad.status, 401);
  console.log('ok  invalid token refused');
  console.log('\nAll end-to-end checks passed.');
} catch (err) {
  console.error(err);
  console.error('\n--- wrangler dev output ---\n' + devLog.slice(-4000));
  process.exitCode = 1;
} finally {
  stop();
}
