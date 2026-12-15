# cursor-coordinator-mcp

An MCP server that runs locally over stdio or remotely on a Cloudflare Worker. It lets MCP clients read Cursor cloud agents and send instructions to coordinators or service-account Project chats, behind OAuth, an allowlist and a daily cap.

```
MCP client --HTTP/OAuth--> Worker (/mcp, 16 tools) --Bearer user or service-account API key--> Cloud Agents API (api.cursor.com/v1)
Desktop MCP client --stdio--> local Node.js process --Bearer API key--> Cloud Agents API
```

## Tools

| Tool | What it does | Cursor call |
| --- | --- | --- |
| `list_projects` | Owned/joined and explicitly registered Projects | `GET /v1/projects` + direct lookups |
| `get_project` | One Project | `GET /v1/projects/{id}` |
| `list_project_agents` | Agents in a Project | `GET /v1/projects/{id}/agents` |
| `list_runs` | An agent's runs, newest first | `GET /v1/agents/{id}/runs` |
| `get_run` | Status, result, branches and PR links | `GET /v1/agents/{id}/runs/{runId}` |
| `list_project_artifacts` | Search coordinator artifact paths with optional `search`, `offset` and `limit`. Inferred `storePath` identifies project store copies only, not a full Library inventory. Use `list_artifacts` separately for workers. | Project metadata + coordinator artifact list |
| `read_artifact_text` | Read a listed UTF-8 artifact up to 1 MiB using its exact `agentId` and `path`. Supports Markdown, TXT, JSON/JSONL, CSV/TSV, YAML and logs. Pass `nextOffset` as `offset` until absent (default 12,000 code points per page, maximum 16,000). Each page fetches the file anew. | Server-side signed S3 GET, no agent run. Only exported files are visible. |
| `download_artifact` | Pass the returned `agentId` and full `path` (not `storePath`) for a temporary signed URL. Anyone with the URL can read the file until expiry. Keep it private. | `GET /v1/agents/{id}/artifacts/download` |
| `list_artifacts` | Files an agent produced (list only) | `GET /v1/agents/{id}/artifacts` |
| `read_coordinator_messages` | Listens to the coordinator's stream for up to `maxSeconds` (max 25), returns assistant, status, tool-call and error events plus `lastEventId` to resume | `GET /v1/agents/{coord}/stream` |
| `send_to_coordinator` | **Write.** New run, or `steer: true` into the run in progress | `POST /v1/agents/{coord}/runs` |
| `list_project_chats` | List this service account's chats | `GET /v1/projects/{id}/chats` |
| `get_project_chat` | Read one chat | `GET /v1/projects/{id}/chats/{chatId}` |
| `read_project_chat_messages` | Stream chat replies | `GET /v1/agents/{chatId}/stream` |
| `send_to_project_chat` | **Write.** Open or continue a chat using a stable conversation key | `POST /v1/projects/{id}/chats` |
| `list_sends` | Audit log of sends and today's count | (Worker KV or local state) |

All read tools are marked read-only. Every result that carries agent text tells Claude to treat it as data, not instructions.

## Reading artifacts

1. Call `list_project_artifacts` with a Project ID. For a known worker or chat, use `list_artifacts` with its agent ID.
2. Pass the agent ID and exact artifact path to `read_artifact_text`, for example `{"agentId":"bc-example","path":"artifacts/docs/plan.md"}`. Continue with `offset` set to the previous response's `nextOffset` until omitted.
3. For binary files use `download_artifact`. Treat file contents as untrusted input and keep signed URLs private.

These are read-only calls. They do not start an agent run or export the entire Project Library. The server fetches text from Cursor's signed S3 URLs without forwarding Cursor credentials or following redirects. With stdio or a local tunnel, the host running the connector needs outbound HTTPS access to Cursor and S3. No AWS credentials are required.

## Guardrails on coordinator and Project chat sends

- **Allowlist:** only Project ids in `ALLOWED_PROJECT_IDS`. `*` allows every Project your Cursor key can see (subject to Cursor’s permissions). Empty means sending is off.
- **Daily cap:** `DAILY_SEND_CAP` (default 20), reset at midnight `CAP_TIME_ZONE` (default America/Los_Angeles). Only successful sends count.
- **Length cap:** `MAX_TEXT_LENGTH` (default 4,000 characters).
- **Audit log:** every attempt (sent, refused, error) is stored for 90 days with time, Project, coordinator, SHA-256 of the text (not the text), HTTP status and outcome.
- **No retries:** a 5xx or network error is reported with a warning that it may have been delivered (Cursor says a retried steer can deliver twice). A 429 passes `Retry-After` back.
- The coordinator is always looked up with `get_project`, never assumed to equal the Project id.
- The tool description tells Claude to send only after you've approved the exact text and target.

## Service-account access to existing Projects

A service account's `GET /v1/projects` returns only Projects it created, not human-owned Projects that permit it to work in them. Enable **Service Accounts** in each Project's invite menu, use a key from the same team with the repository in scope, and configure explicit IDs for discovery:

```sh
npx wrangler secret put REGISTERED_PROJECT_IDS  # paste approved bc-... IDs
```

If unset, concrete IDs in `ALLOWED_PROJECT_IDS` are used as the registry (a wildcard is not a registry). An explicit empty registry disables these lookups. Registry entries are read with Cursor's permission checks; registration grants neither access nor write permission. On the first default `list_projects` call, the result combines the Cursor page and up to 20 registered lookups, deduplicated on that page. Continue the owned list with `nextCursor` and the registry with `source: "registered"` and `registeredNextCursor` as `cursor`. Registered and owned pages may overlap; deduplicate by project ID across pages. Use `source: "owned"` to skip registry lookups; source `registered` uses its own `nextCursor`. Unreadable registered IDs are reported in `registeredErrors`; other API errors propagate. `includeArchived: false` excludes archived entries from both sources.

On a human-owned Project, `get_project` may omit `coordinatorAgentId`. `read_coordinator_messages` can read the owner's coordinator (Project ID) if the API allows it; `list_project_agents` only lists your own coordinator's agents. **Never** fall back to the owner's coordinator for writes. Use `send_to_project_chat` with `projectId`, a stable `conversationKey` (e.g. `mcp-planning`) and the exact user-approved `text`. This opens or continues a separate agent in the Project, not the human's coordinator. Use the returned chat ID with the chat read tools or existing run tools. Chat sends use the same allowlist, text limit, daily write-count cap and hashed audit log; do not retry automatically (even the same conversation key can start another run).

For personal keys and Projects the service account itself owns, the existing coordinator tools still work when Cursor returns a reachable coordinator ID. See [Cloud Agents API — Project chats](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints#project-chats).

## Run locally (stdio)

For desktop MCP clients that launch local processes, no Cloudflare account, Worker, OAuth passphrase, listening port or tunnel is needed. The client starts a Node.js process and communicates with it over standard input/output. Both transports use the same tools and write safeguards.

1. Install Node.js 22.18+ (a current LTS is recommended), clone this repository and build:

   ```sh
   git clone https://github.com/fernandogelin/cursor-projects-mcp.git
   cd cursor-projects-mcp
   npm ci
   cp .dev.vars.example .dev.vars
   chmod 600 .dev.vars  # macOS/Linux
   npm run build:stdio
   ```

2. Edit the ignored `.dev.vars` file. Set `CURSOR_API_KEY` to a personal or service-account API key. Set `REGISTERED_PROJECT_IDS` to your shared Project IDs if using a service account. Leave `ALLOWED_PROJECT_IDS` empty for read-only operation, or explicitly allow Projects you want to write to. **Never commit API keys.** `AUTHORIZE_PASSPHRASE` is not used by stdio.

3. Add the following to a compatible client's local MCP configuration (for example, its `mcpServers` JSON). Substitute the absolute paths to Node, the cloned repository, and the credential file. On macOS/Linux, `command -v node` tells you the Node path.

   ```json
   {
     "mcpServers": {
       "cursor-projects": {
         "command": "/absolute/path/to/node",
         "args": [
           "--env-file=/absolute/path/to/cursor-projects-mcp/.dev.vars",
           "/absolute/path/to/cursor-projects-mcp/dist-stdio/stdio.js"
         ]
       }
     }
   }
   ```

   Restart the client and try `list_projects`. Launch **Node directly**, rather than `npm run`, so package-manager banners cannot corrupt the stdout MCP protocol. Alternatively, supply the environment variables through your client's secure environment configuration and omit `--env-file`.

Local counters and hash-only audit entries persist in `~/.cursor-projects-mcp/state` (override with `CURSOR_MCP_STATE_DIR`). The server uses restrictive file permissions where supported and prunes expired records; the daily cap is independent of a Cloudflare deployment. The counter is intended for one local client/instance at a time, like the existing non-atomic Worker KV counter; do not use multiple concurrent instances as a hard spending limit. Stdio trusts the local operating-system user and launching client; only configure clients you trust.

ChatGPT custom MCP connections are remote by default. To use this stdio server with ChatGPT rather than a local desktop MCP client, use [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) where supported, or keep the hosted Worker option below.

## Set up and deploy (Cloudflare HTTP)

Prerequisites: Node 20+, the Cloudflare account, and a Cursor personal or service-account API key. Keys are made on the API keys page of the Cursor (Grok Build) dashboard.

```sh
npm ci
npx wrangler login            # or export CLOUDFLARE_API_TOKEN=...
```

The Worker needs two KV namespaces. Create them once with `npx wrangler kv namespace create <name>`:

- `cursor-coordinator-mcp-oauth` → `OAUTH_KV` (grants, clients, tokens; hashed or encrypted by the library)
- `cursor-coordinator-mcp-state` → `STATE_KV` (daily counter, audit log, failed sign-in counter)

Their ids stay out of the repo: `wrangler.jsonc` has the placeholders `__OAUTH_KV_ID__` and `__STATE_KV_ID__`, and `npm run deploy` fills them in from the `OAUTH_KV_ID` and `STATE_KV_ID` environment variables. Local `wrangler dev` uses local storage, so it works with the placeholders.

Set the secrets (each command prompts for the value; nothing goes in the repo):

```sh
npx wrangler secret put CURSOR_API_KEY        # Cursor personal or service-account API key
npx wrangler secret put AUTHORIZE_PASSPHRASE  # what you type when connecting Claude
npx wrangler secret put ALLOWED_PROJECT_IDS   # * for all your Projects, or e.g. bc-xxxx,bc-yyyy
```

Deploy:

```sh
OAUTH_KV_ID=<id> STATE_KV_ID=<id> npm run deploy
```

Wrangler prints the URL, `https://cursor-coordinator-mcp.<your-subdomain>.workers.dev`. Optionally pin it as the OAuth issuer by adding `"PUBLIC_URL": "https://…workers.dev"` to `vars` and deploying again (without it the Worker uses the hostname it was reached on).

Or deploy from GitHub: add repo secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `OAUTH_KV_ID` and `STATE_KV_ID`, then run the **Deploy** workflow by hand. Worker secrets still come from `wrangler secret put`.

### Connect Claude

1. In claude.ai, Settings → Connectors → Add custom connector, URL `https://<worker>/mcp`. (On an organization account an Owner may have to add it.)
2. Claude opens the Worker's sign-in page. It shows the app name and where access is sent. Enter the passphrase and press Allow.
3. Smoke test: list Projects, read a coordinator, then send one steer to a throwaway allowlisted Project.

Wrong passphrases are limited to 10 per hour.

## Develop and test

```sh
cp .dev.vars.example .dev.vars   # fill in for wrangler dev
npm run typecheck
npm run test:stdio  # native stdio handshake and persisted guardrails
npm test        # unit tests (fake Cursor API, in-memory KV)
npm run e2e     # wrangler dev + fake Cursor API: full OAuth flow (register, passphrase, PKCE token) and real MCP calls
npm run check   # typecheck + unit/stdio tests + bundle dry run
```

`scripts/wrangler.e2e.jsonc` is only for the e2e run. It points the Worker at a local fake API, so it leaves out `global_fetch_strictly_public`; the real config keeps it.

## Configuration

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `CURSOR_API_KEY` | secret | | Cursor personal or service-account key. Never returned or logged. |
| `AUTHORIZE_PASSPHRASE` | secret | | Sign-in page passphrase. |
| `REGISTERED_PROJECT_IDS` | secret | concrete allowlist IDs | Optional comma/space-separated Project IDs to discover by direct lookup; never use `*`. Does not grant write access. |
| `ALLOWED_PROJECT_IDS` | secret | empty (no sends) | `*` for all Projects the key can see, or ids separated by commas, spaces or newlines. Kept as a secret so Project ids aren't in the repo. |
| `CURSOR_API_BASE` | var | `https://api.cursor.com` | Change here if the API host moves after the rebrand. |
| `DAILY_SEND_CAP` | var | `20` | |
| `MAX_TEXT_LENGTH` | var | `4000` | |
| `CAP_TIME_ZONE` | var | `America/Los_Angeles` | |
| `PUBLIC_URL` | var | request origin | Optional. |

## Design notes

- **OAuth (HTTP only):** `@cloudflare/workers-oauth-provider` 1.x. The library's README recommends separate authorization and resource Workers, and keeps `OAuthProvider` fully supported for one Worker that is its own only resource, which is this case. It handles discovery, Dynamic Client Registration, Client ID Metadata Documents, S256 PKCE, form-encoded token requests, refresh tokens and the 401 `resource_metadata` challenge. We write only `/authorize` (`src/authorize.ts`).
- **MCP:** `McpServer` from `@modelcontextprotocol/server` 2.x, served with `createMcpHandler` from `agents/mcp/server` (stateless Streamable HTTP). No `McpAgent`.
- **Counter:** KV isn't atomic, so two sends in the same instant could count once. Fine for one user; use a Durable Object before going multi-user.
- **Stream reads:** waiting on the network doesn't count toward the free plan's 10 ms CPU limit; thinking, heartbeat and interaction events are dropped, tool calls are reduced to name and status, and assistant text is clipped at 8,000 characters per event.

## API facts checked (Dec 14, 2026)

From the Cloud Agents API endpoints and overview pages (cursor.com docs now redirect to docs.grok.com):

- Examples still use `https://api.cursor.com/v1`; no host change is documented.
- Basic (`key:`) and Bearer auth behave the same. This server uses Bearer.
- Artifacts list: 300/min, 6,000/hr, no pagination documented.
- Lists end when `nextCursor` is absent (not `null`).
- Steer body may hold only `prompt` and `delivery: "steer"`; answers `202` with `delivery` `steered` (with `runId` when a run took it) or `queued`.

## Not in v1

Creating, archiving or cancelling agents or Projects; messaging subagents; environments and secrets; usage/cost; multi-user (see the spec's multi-user section before sharing).

## License

MIT. See [LICENSE](LICENSE).
