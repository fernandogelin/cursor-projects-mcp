import { createMcpHandler } from 'agents/mcp/server';
import { loadConfig, type Env, type GrantProps } from './env.js';
import { buildCoreDeps, buildServer } from './mcp.js';
import type { ToolDeps } from './tools.js';

export { SERVER_NAME, SERVER_VERSION, buildServer } from './mcp.js';

export function buildDeps(env: Env, props: Partial<GrantProps> | undefined): ToolDeps {
  return buildCoreDeps(loadConfig(env), env.STATE_KV, props?.userId);
}

/** The protected /mcp handler. OAuthProvider has already validated the bearer token. */
export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props?: GrantProps }).props;
    let deps: ToolDeps;
    try {
      deps = buildDeps(env, props);
    } catch (err) {
      return new Response((err as Error).message, { status: 500 });
    }
    const handler = createMcpHandler(() => buildServer(deps), { route: '/mcp' });
    return handler(request, env, ctx);
  },
};
