# Security

## Intended deployment
Deploy a separate instance per individual. Do not expose your own Worker token, connect it to untrusted agents, or let unrelated users use your instance. It is not a multi-tenant service or audited security product. Sharing the source code is not the same as sharing access to a deployed server.

## Important controls and residual risks

- All MCP methods require a distinct high-entropy bearer token; requests fail closed if it is absent or too short. Requests from an unexpected Origin are denied. The token is a bearer credential: a holder can retrieve personal memories and invoke permitted writes. Rotate immediately if leaked.
- The Omi key is stored in Cloudflare's encrypted secrets and sent only to the documented Omi API host. Redirects are not followed. Limit Omi scopes, revoke unused keys, and keep token material out of Git, issue reports, screenshots, exported logs, and chat.
- Reads can return sensitive conversation or profile data. Only grant access to trusted AI clients and projects; limit what you retrieve, and obtain appropriate consent to capture or share conversations. A read requires the same bearer token as a write.
- Writes request private visibility and source labels. A single Durable Object serializes mutations; current revisions require exact current content, eligible evidence, and a bridge-owned private record. Older records remain immutable. Metadata in the Durable Object contains opaque fingerprints, record IDs and links, dates, and source/topic labels, not raw memory bodies. This is not an independent source identity or multi-tenant permission system. Direct Omi writes can bypass it. Omi may normalize text and return briefly stale search/list responses. Do not retry ambiguous writes without checking the current record.
- The Worker intentionally exposes no delete tool. It has bounded request sizes, result sizes and pagination, but no built-in per-client rate limiter or revocation list. Add appropriate Cloudflare access controls and rate limiting if exposed to more than your own trusted agents.
- Invocation logging and previews should be disabled. If enabling temporary diagnostics, redact credentials and query strings, never log memory bodies, and disable logging after the check.
- A shared token makes platform/agent labels self-reported, not cryptographically verified. An optional private excluded-topic binding provides literal term checks; it is not a classifier. Pending operations can require manual investigation, never blindly retry.
- Before publishing a fork, check its entire Git history and configuration for secrets and private URLs; rotate any exposed credentials. Keep `.env`, `.dev.vars` and credential files out of source control.

If you find a potential security issue, report it privately to the repository owner via GitHub's private vulnerability-reporting feature, if enabled. Do not include credentials, personal memory content or exploit a live instance.
