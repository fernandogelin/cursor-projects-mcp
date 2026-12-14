import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig, type ConfigEnv } from './env.js';
import { LocalState } from './local-state.js';
import { buildCoreDeps, buildServer } from './mcp.js';

try {
  const config = loadConfig(process.env as ConfigEnv);
  const stateDir = resolve(process.env.CURSOR_MCP_STATE_DIR || join(homedir(), '.cursor-projects-mcp', 'state'));
  const state = new LocalState(stateDir);
  await state.initialize();
  const deps = buildCoreDeps(config, state, 'local');
  // The SDK handles both modern and legacy MCP handshakes; stdout is protocol only.
  serveStdio(() => buildServer(deps), {
    onerror: (err) => console.error('MCP transport error:', err.message),
  });
} catch (err) {
  console.error('Cursor MCP startup failed:', (err as Error).message);
  process.exitCode = 1;
}
