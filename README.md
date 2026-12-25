# Omi Memory MCP

A Manna Labs project.

A self-hosted, single-user Cloudflare Worker that exposes a scoped [Omi Developer API](https://docs.omi.me/doc/developer/api/overview) integration over [Model Context Protocol](https://modelcontextprotocol.io/). Use it to share relevant memory and conversation context between MCP-capable AI tools, including Composio.

**Each user deploys their own Worker and supplies their own credentials.** This repository contains code, not a shared server or an Omi account. It is an independent project, not an official Omi or Cloudflare product.

## Capabilities

- Read and search memories and conversation summaries.
- Read action items, daily summaries, goals and the generated profile.
- Optionally retrieve a specific conversation's transcript with bounded pagination.
- Create private source-tagged logical memories up to 4,000 characters, transparently split/reassembled across Omi records; preserve immutable revisions and resolve current state with a shared write coordinator.
- Check API scopes and read endpoint health without returning API keys or account data.
- No delete tool, no automatic conversation uploads, optional scheduled D1 reconciliation.

## Setup

### 1. Prepare credentials

Create an Omi Developer API key at [app.omi.me/developers](https://app.omi.me/developers). For the full set of implemented tools, use the least-privilege scopes `memories:read`, `memories:write`, `conversations:read`, `action_items:read`, and `goals:read` (other upstream reads may depend on account features). You do not need an Omi MCP key. Choose read-only scopes if you do not need write access.

Generate a separate random access token for your Worker, e.g. `openssl rand -hex 32`. A password manager or OS cryptographic random generator is suitable as well. Use a high-entropy 64-character hex token and save both credentials privately. Never commit them.

### 2. Deploy your Worker

Use Node.js 22 or later and a Cloudflare account.

```sh
git clone https://github.com/ai-manna/omi-memory-mcp.git
cd omi-memory-mcp
npm test
npx wrangler@latest login
npx wrangler@latest deploy
npx wrangler@latest secret put MCP_ACCESS_TOKEN
npx wrangler@latest secret put OMI_DEVELOPER_KEY
```

Wrangler will prompt for each value; use the **raw** key in each prompt. See [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) for dashboard setup and key rotation. Until the access token is configured, the service fails closed. Configure your own Worker name if desired. Keep preview URLs and logs disabled unless needed for limited diagnostics.

Your server URL is `https://<worker-name>.<your-workers-subdomain>.workers.dev/mcp`. Do not use another person's deployed endpoint or share a token.

### 3. Connect to Composio or another MCP client

Add a custom remote MCP server (Streamable HTTP) with the URL above. Use API-key authentication with header `Authorization` and value template `Bearer {{generic_api_key}}` in [Composio's Custom MCP configuration](https://docs.composio.dev/docs/extending-sessions/custom-mcp). Enter your **Worker access token** (not the Omi Developer API key) as the raw connected account API key. Restrict the toolkit/connection to your personal project; check Composio's access controls before sharing any project.

In an MCP client that accepts explicit headers, use `Authorization: Bearer <YOUR_WORKER_ACCESS_TOKEN>` and the same endpoint. The Worker returns JSON responses over HTTP POST; authenticated GET requests receive 405 because standalone SSE streams are not offered.

### 4. Verify

Call `get_connection_status` first. A successful authenticated key probe, successful read probes, and `memory_write_scope: true` indicate that your Omi key can access the documented API. They do not prove that a real write has succeeded. Create a clearly labeled, non-sensitive private current test fact using `sync_memory`, then revise with exact returned content and read history before using actual data.

Omi can normalize newly created memory text and reuse cached list results for a short time. Use the actual returned/current text as `expected_content` for updates. Confirm private visibility and the current ID. A revision returns a new logical ID, preserves the old record, and requires source and evidence. Submit long notes as one logical input: the bridge handles splitting; incomplete groups do not become current. Search/read results can lag briefly; inspect the record before retrying an uncertain write.

A 401 from an unauthenticated Worker request is expected. HTTP 503 means its access-token configuration is missing, invalid or too short. An Omi 403 with `developer_memory_access_not_ready` indicates the upstream account must be provisioned; changing the token will not resolve that gate. See [Omi memory API docs](https://docs.omi.me/doc/developer/api/memories).

## Architecture

```text
MCP client -> HTTPS + access token -> Worker -> SQLite Durable Object -> Omi Developer API
```

The Developer key stays in encrypted Worker secrets. The coordinator persists revision metadata and temporary queued payloads. Optional D1 storage holds searchable private bridge notes. See [Multi-agent memory sync](MEMORY_SYNC.md) for the protocol, limitations, migration steps and reusable skill. Tool results go back to the authenticated MCP client. There are no hardcoded user accounts, deployed service URLs, API key values, or stored conversation records in the repository.

## Security and limitations

This is an individually operated bridge, not a production-ready multi-user service. Possession of the access token grants access to the tools and the Omi account configured on that Worker. Use a unique Worker per account, keep the token private, rotate it on compromise, and consider additional per-client quotas and access controls. The Worker serializes mutations and enforces revision rules but does not authenticate independent source labels or provide per-client/field permissions. Caller-side instructions are not a security boundary. See [SECURITY.md](SECURITY.md).

Tests run offline using synthetic credentials and mocked Omi responses. No test calls a real Omi account.

## License

MIT (see [LICENSE](LICENSE)).

## v5 operations

Run `npm test` on Node 22.13+ or Node 24. Refresh tool discovery after deployment. Existing clients can read the usage snapshot on `get_memories` and query D1 with `search_memories` using the prefix `mirror:`.

- `get_api_usage` reports bridge-local rolling budgets, cache hits, pending jobs and the latest 64 outcomes. Timestamps are Unix milliseconds. Other clients that bypass this Worker can consume additional quota. Keep one coordinator per account. Memory reads and single writes each have 108 calls/hour, with 24 creates/minute, 12 separate batch calls/hour, 54 conversation reads/hour including at most 22 transcript reads, and 100 other reads/hour. Upstream throttling takes precedence.
- Repeated identical memory searches and lists use a 30-second in-process cache of up to 32 bounded responses. Writes invalidate it. Revision checks still read Omi.
- `sync_events` accepts 1–8 event objects under `events`. They share an upstream scan and have independent outcomes. A new multipart note with distinct chunks uses one native batch. Never replay an entire group after a partial failure.
- A queued response is pending. Follow its job ID in `get_api_usage`. Only safe throttling failures are automatically rescheduled. The queue holds up to 64 jobs with 8 retry attempts and a 24-hour retry window. Reconcile needs_review outcomes manually. No automatic replay following uncertain delivery.
- Optional D1 setup: create a private database with Wrangler and use its returned ID in the commented binding in wrangler.toml. Keep database IDs deployment-specific. The authenticated coordinator creates the table on first use. It incrementally writes through completed notes, removes superseded records and reconciles every six hours after the first coordinator call. Full scans are bounded to 20 pages of 25 records. Incomplete scans do not prune the index. Failed refreshes retry after at least 30 minutes.
- `search_memory_mirror` performs case-insensitive literal keyword matching (up to 10 terms) on private bridge memories. It omits entries older than 24 hours since indexing. This snapshot does not include raw recordings, conversations, unrelated Omi notes or superseded revisions. Search can fall back to D1 on upstream throttling. Check Omi for authoritative state.
