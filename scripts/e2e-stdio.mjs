// Exercise the real stdio transport with no network or live Cursor credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const dir = await mkdtemp(join(tmpdir(), 'cursor-mcp-stdio-'));
const key = 'fake-stdio-key';
async function withClient(fn) {
  const child = spawn(process.execPath, ['dist-stdio/stdio.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CURSOR_API_KEY: key, CURSOR_MCP_STATE_DIR: dir,
      CURSOR_API_BASE: 'https://example.invalid', ALLOWED_PROJECT_IDS: '', REGISTERED_PROJECT_IDS: '' },
  });
  const closed = once(child, 'close');
  const pending = new Map();
  let stderr = '';
  let protocolError;
  child.stderr.on('data', data => { stderr += data; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      assert.doesNotMatch(line, new RegExp(key));
      const message = JSON.parse(line);
      assert.equal(message.jsonrpc, '2.0');
      pending.get(message.id)?.(message);
    } catch (err) {
      protocolError = err;
      child.kill();
    }
  });

  let nextId = 0;
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  async function rpc(method, params = {}) {
    const id = ++nextId;
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stdio request timed out: ' + method + '\n' + stderr)), 10000);
      pending.set(id, message => { clearTimeout(timer); resolve(message); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    pending.delete(id);
    assert.equal(response.error, undefined, JSON.stringify(response));
    return response.result;
  }
  try {
    const initialized = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-smoke', version: '1' } });
    assert.ok(initialized.serverInfo.name);
    notify('notifications/initialized', {});
    await fn(rpc);
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    const [code] = await closed;
    clearTimeout(timer);
    assert.equal(protocolError, undefined);
    assert.equal(code, 0, stderr);
  }
}
const content = result => JSON.parse(result.content[0].text);
try {
  await withClient(async rpc => {
    const { tools } = await rpc('tools/list');
    assert.ok(tools.find(t => t.name === 'list_projects')?.annotations.readOnlyHint);
    assert.equal(tools.find(t => t.name === 'send_to_project_chat')?.annotations.readOnlyHint, false);
    const denied = await rpc('tools/call', { name: 'send_to_project_chat', arguments: { projectId: 'bc-fake', conversationKey: 'test', text: 'not allowed' } });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /ALLOWED_PROJECT_IDS/);
  });
  await withClient(async rpc => {
    const log = content(await rpc('tools/call', { name: 'list_sends', arguments: {} }));
    assert.equal(log.sentToday, 0);
    assert.equal(log.sends[0].action, 'send_project_chat');
    assert.equal(log.sends[0].outcome, 'rejected');
    assert.ok(log.sends[0].textSha256);
    assert.doesNotMatch(JSON.stringify(log), /not allowed/);
  });
  console.log('stdio handshake, tool registration, write guardrail and persisted audit passed.');
} finally {
  await rm(dir, { recursive: true, force: true });
}
