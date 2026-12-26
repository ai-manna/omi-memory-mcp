# Multi-agent memory synchronization (v4)

The MCP is the enforcement point; the skill is a human/agent-facing guide. All writes through the bridge go through a single SQLite-backed Cloudflare Durable Object, which serializes mutations. Omi holds the actual memory text and immutable revision records; the coordinator holds opaque operation fingerprints, record IDs, links, dates, topic/source metadata, and pending-operation markers, not raw conversations or memory bodies.

## Two kinds of memory

* **Current:** a durable fact, preference, goal or current project state. Use a lower-case stable topic key (for example `project.example.status`). Search first. Create a first current fact with `sync_memory`, or adopt/revise an existing private bridge record by specifying its ID and exact returned content. A revision writes a **new Omi record** and marks the old ID superseded in the bridge projection. No previous Omi record is patched or deleted. Use the new returned ID next time.
* **Event:** a dated decision, accomplishment, change, or observation. Use `sync_memory` with `mode: "event"`, the actual ISO effective date, evidence and source. Events cannot be edited; append a correcting event if needed. Legacy `save_memory` appends events and uses today's date unless given an effective date.

The current state and its revision history are returned by `get_memory_history` with a topic key or memory ID. Memory lists and searches are annotated with the known current/superseded/event state. Omi's native application can still display older records as separate memories; the bridge is the current-state projection. Existing unclassified bridge records are preserved and can be adopted by ID, not automatically rewritten.

## Agent protocol

1. Call `get_sync_policy` and search relevant memories before deciding whether new information is useful.
2. Choose a stable existing key for a standing fact; check history. Do not invent parallel keys for the same fact. Use dated events for milestones or hypotheses.
3. Supply the actual source (`chatgpt`, `claude`, `grokbot`, or `other`); when using other, supply a descriptive agent_label. Labels identify the claimed platform/agent, not cryptographic identity. If one Composio connection is shared, the server cannot independently verify which platform called it.
4. Current changes require `user_confirmed` or `verified` evidence. Newer explicit user corrections outrank older conflicting evidence; a user-confirmed fact cannot be changed through a mere verified observation. If dates or source authority conflict, stop and clarify.
5. To revise, provide current ID, exact returned `expected_content`, new content, source, evidence, effective date and stable topic key. New logical content may be up to 4000 characters; the bridge automatically splits and reassembles it. Expected content permits up to 12000 characters for exact comparison of the reassembled, possibly normalized record. The result returns a NEW ID. On stale conflict, re-read and reconcile; never silently overwrite.
6. Save only authorized, useful, concise facts. Never save passwords, raw chat transcripts, confidential employer or third-party records. An optional private Worker binding `MEMORY_EXCLUDED_TERMS` (JSON array of strings) blocks listed topics at write time. This is a literal defense, not a semantic privacy guarantee.
7. Do not repeat an ambiguous POST. The coordinator leaves an operation marker and blocks competing revisions until the Omi result can be reconciled. An unresolved marker may require an operator to investigate; never delete it blindly.
8. Only sync meaningful changes; don't copy other agents' memories back as new observations. Dates and source labels matter. Do not confuse a hypothesis, model output or draft with a confirmed decision.

## Deployment and compatibility

Deploy from the repo with Wrangler to provision the SQLite Durable Object binding and declarative export in `wrangler.toml`. The bridge refuses writes if this binding is missing. Existing v3 Omi records remain untouched. Refresh custom MCP tool discovery after upgrading: `update_memory` now requires source and evidence and creates a new revision ID instead of editing in place. The new `sync_memory`, `get_memory_history`, and `get_sync_policy` tools are preferred. Read-only clients can continue to use existing tool names.

The bridge scans a bounded number of Omi pages and may refuse writes when coverage is marked incomplete. Omi's search indexing/normalization can lag; history retrieval also checks the relevant category feed when a linked record is absent from the default list. Legacy bridge memories are labeled legacy until explicitly adopted or revised. Exact normalized duplicate detection is not semantic equivalence; the agent must still search relevant topics. The coordinator only serializes callers using this MCP. Direct edits in Omi or another connector can bypass it. Do not treat a shared bearer token as proof of a caller's identity. This is a single-user system, not a multi-tenant access boundary.

No automatic schedule is installed by deploying the server. Configure each agent's own sync job or skill separately. This project includes a generic skill in `skills/omi-memory-sync/SKILL.md` that can be reused in supported clients.

## Transparent long memories (v4.1)

Supply a single logical memory of up to 4000 characters to any write tool. Short memories use one Omi record; longer memories are split on reasonable text boundaries into numbered, private, <=500-character records. The bridge stores only physical IDs, ordering and status in the coordinator. Reads/search/history coalesce linked parts into one logical record and expose one current revision ID. Native Omi may display separate physical records. Omi can normalize each part; the logical content is the joined **stored** text, not guaranteed byte-identical to the submitted text. Always use the returned logical content for exact revision comparison.

Incomplete groups are not published as current or event records; prior current state is retained. The MCP returns an explicit incomplete result if an already committed logical record cannot be fully read. Indexing and default list feeds can lag; the coordinator checks relevant categories. Physical part tags are not meant to be edited directly in Omi.

A definitive upstream HTTP 429 leaves completed parts staged and records the Retry-After cooldown (or a conservative fallback). A queued result is pending. Do not retry queued jobs. Inspect get_api_usage and reconcile needs_review outcomes. Only retry a definitively rejected, unqueued request after its cooldown, preserving its exact arguments and source. Other ambiguous failures do not automatically retry. Interrupted writes may require reconciliation if Omi has not indexed the uncertain part. The optional private operator-only MEMORY_LEGACY_429_RECOVERY JSON map of exact operation SHA-256 fingerprints to ISO expiration times permits a specifically proven pre-v4.1 HTTP 429 to resume after at least 15 minutes and only if no matching record is found. Do not use it for uncertain network/server failures, never put recovery entries in public code, and remove them when resolved. The bridge does not bypass upstream rate limits or guarantee availability.

Agent-facing "content" is one record; do not split manually. Keep memories useful and focused rather than padding them to the limit.


## Primary D1 acceptance and eventual Omi synchronization

When `MEMORY_PRIMARY=1`, use the existing stable tools exactly as before.
A response containing `local_committed: true` and `status: queued` means
D1 has committed a local memory. Read it from ordinary search, list, or history;
do not retry. The stable D1 memory ID and exact original local text are the
revision selectors. `omi_id` appears after remote synchronization.
The local status is pending, synced, or needs_review. Review is not an
automatic retry signal. Continue to preserve source, effective date, evidence,
and prior revisions. Current data is the local bridge journal and bounded
upstream snapshot; direct native Omi edits are not immediately incorporated.
For explicit upstream verification use `live: true` (subject to real Omi
limits), and use `get_api_usage` for queued/review status. Do not interpret
a local accepted write as an Omi-confirmed write.
