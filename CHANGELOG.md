# Changelog

## 1.20.0

- Fixed: a prompt that triggered a targeted entity search also cut the **baseline** recall off after 6 seconds. The baseline now uses the configured `timeoutMs`; the 6-second cap applies only to the entity follow-up and the topic documents lane.

## 1.19.0

- Each result's location now ends with its document date when the service sends one: `dated` (from the document or its path), `file modified` or `sent` (mail). Unknown dates are not shown. Needs openclaw-memory >= 1.46.0.
- A failed, timed-out or cooling-down rerank now appears as a `rerank:` warning in tool results and as a notice in automatic recall. The wording is adapter-owned and derived from the service's structured rerank status, so it also works with older services.
- The low-confidence notices now say "no meaningful lexical match", matching openclaw-memory 1.46.0.
- Compatible both ways: older services send no dates; older adapters ignore the new fields and show the service warning. Deploy order does not matter.

## 1.18.0

- Subagent sessions now inherit the **private** memory audience when the session that spawned them (through any number of nested spawns) is an owner private chat. The adapter consumes only the host-minted `ctx.memoryAudience` (`owner-private`, same agent id, passing `assertMemoryAudienceCurrent()`), which OpenClaw resolves by validating every spawn-lineage hop; it does not walk lineage itself and ignores tool arguments and plugin config.
- Unchanged and fail closed: subagents whose parent is a group/channel/cron/unknown session, with missing, stale, malformed or other-agent audiences stay `group`; cron/heartbeat/memory triggers stay `group`. Facts and the private mail lane still refuse subagents.

## 1.17.0

- Add a per-turn **memory audience** (`private` / `group`) derived only from host context (`ctx.chatType`, `ctx.sessionKey`, `ctx.trigger`) and sent as `audience=` on every `/unified/search` request, in both the `before_prompt_build` injection and the `unified_memory_search` tool path (including the topic documents lane, entity follow-up and native-routing service lanes). Direct (`telegram:direct`, `dashboard`) and `agent:<id>:main` sessions are `private`; group, channel, cron/heartbeat/memory-trigger, subagent, missing or unparseable contexts are `group` (fail closed). Plugin config cannot override the derived audience.
- Defence in depth: for a `group` audience the client keeps only archive rows from group/channel sessions and drops everything else (private transcripts, main memory, documents, mail), before `maxResults` is applied; alternate provenance is limited to group sessions. Native memory routing is refused for a group audience.
- Facts recall and the private mail lane (already owner-private guarded) now send `audience=private` explicitly.
- Requires openclaw-memory >= 1.45.0 for server-side enforcement. Older services ignore `audience`; the client-side filter still applies. **Rollout:** deploy the service first, then this adapter, then set the service's `AUDIENCE_DEFAULT=group`.
- Behaviour change: contexts without a recognised private `sessionKey` (for example subagents and cron) now receive group-only memory.

## 1.16.0

- Add the `attest` fact action: attach document `evidence[]` (`kind: document`, documents-root relative `ref`, optional `evidence_date`) to exactly one current owner-stated fact. The read-back fields are copied from `GET /facts/current`, the read-back shows the fact id, unchanged value and new document file names, and confirmation must return the same fact id. `evidence` is rejected on other actions. Requires openclaw-memory #66/#67.
- Document refs use a path-aware credential screen (whole-ref credential patterns, per-word opaque-run check); all other fields keep the full screen.

## 1.15.2

- Return actionable, coded fact proposal/confirmation errors for expiry, supersession, lost/reset drafts, unsafe-content rules and backend validation. Rejected values and arbitrary backend bodies are never echoed; generic backend validation receives labelled local schema hints.
- Retain drafts after backend/transient confirmation errors for same-id retries until expiry, while serializing concurrent confirms and consuming only validated successful responses. Uncertain outcomes are never acknowledged as saves.
- Allow glucose-monitoring descriptions for `health.device` without removing credential, dosage or other transient-health screening.
- Skip automatic facts quietly when the hook lacks the owner flag (debug diagnostic only); explicit tools and all authorization gates remain fail-closed.

## 1.15.1

- Freeze the `score` low-confidence rule at a default threshold of `0.44` (was
  `0.35`), and treat an empty native result as score `0` so it is flagged.
  Empty flagged native results now disclose "nothing good found" (receipt status
  `no_match`) instead of a verified absence; unavailable and partial-coverage
  notices still win, and a strong service hit lifts the flag. The `score` rule
  remains a provisional calibrated heuristic (development margin `0.000239`,
  overlapping held-out scores) pending validation on an untouched memory-only
  set at F.1 scope.
- The shared default low-confidence threshold moves to `0.44`, so `lexical` users
  without an explicit `lowConfidenceScore` also inherit it; set the threshold
  explicitly to keep the old value.
- The legacy prompt hook applies the same coverage precedence as receipts with
  `requireServiceCoverage: true`, and a strong service copy of a native-owned
  note lifts the flag even when merging filters it out.
- Behaviour change in every mode: an empty native result with a partial native
  index reports `unverified` coverage instead of verified absence.

## 1.15.0

- Add a disabled-by-default private mail lane (`mail.enabled`). `unified_memory_search` gains `scope: "mail"`, which calls the memory service's protected `/unified/search?scope=mail` lane with the new `mail.accessToken` SecretRef sent as `X-Mail-Access`. Optional `mail.intentRouting` appends a labelled mail section to `all`-scope queries with explicit mail wording. The prompt hook never searches mail.
- The mail token is sent only after the facts owner-private guard (now shared as `ownerPrivateGuard`) passes before and after the request: group chats, other users, cron/heartbeat/plugin-woken turns, forwarded input and subagent sessions are refused. Refusals and failures are disclosed as unavailable, never as "no mail"; logs carry static reason codes only.
- Requires openclaw-memory 1.24.0+ with `MAIL_ACCESS_TOKEN` configured. **Activation needs a Gateway restart**: SecretRef paths added to the manifest after Gateway boot are not prepared by a plugin install/reload (the same applied to `facts.bearerToken`).

## 1.14.0

- Add disabled-by-default native memory routing (`nativeRouting`). When enabled, `unified_memory_search` (scopes `all`/`main`) and the prompt hook search curated memory and notes (optionally session transcripts) through OpenClaw's native memory provider lease, called with the turn's own session authority and host-minted memory audience. Documents, archive and outputs/projects stay on the external service; identifier-like queries run both lanes and keep the service's exact hits.
- With routing on, the prompt hook no longer runs a service `scope=all` search on every turn. The service runs only for the topic-triggered documents lane, identifier-like prompts (`scope=main`), the targeted entity lookup, an optional `promptServiceScope`, or as a `scope=main` fallback when native memory fails.
- Add a per-source quota for native results (`nativeRouting.sourceQuota`, default 3 notes + 2 session chunks): with both corpora configured, each is searched separately, then merged by score with free slots filled from leftovers, so session chunks cannot crowd out notes.
- Add native low-confidence disclosure via `nativeRouting.lowConfidenceMode`, default `off` because an absolute score does not separate no-match from correct hits once sessions are indexed: `score` (best score below `lowConfidenceScore`, default `0.44`; an empty native result scores 0) or `lexical` (no query-term overlap and a weak score; both must agree). The `score` rule is a provisional calibrated heuristic (development margin 0.000239, overlapping held-out scores) that needs validation on an untouched memory-only set at F.1 scope. Empty flagged native results disclose low confidence ("nothing good found", receipt status `no_match`) instead of a verified absence; unavailable and partial-coverage notices win and a strong service hit lifts the flag. An empty native result with a partial native index now reports unverified coverage. Native failures always add a fixed unavailable notice and never yield verified-absence receipts.
- The shared default low-confidence threshold moves from 0.35 to 0.44, so `lexical` users without an explicit `lowConfidenceScore` also get the new default; set the threshold explicitly to keep the old value. The legacy prompt hook applies the same coverage precedence as receipts (with `requireServiceCoverage`, a service response without coverage is unverified, not no-match), and a strong service copy of a native-owned note lifts the flag even when merging filters it out.
- Receipts accept the exact list of searched sources for routed searches. No behaviour changes while `nativeRouting.enabled` is unset or false.

## 1.13.0

- Preserve ordinary unified memory search when private facts are unauthorized or fail (including timeouts and malformed state). Prepend the facts-only unavailable notice, retain normal search parameters, formatting and receipts, and log the bounded reason code. Fallback requests use neither fact markers nor the facts bearer token and never emit fact state. Authorized successful recall and authorization rules are unchanged.
- Add privacy-safe internal reason diagnostics for owner-private fact hook recall, tool recall, proposals and confirmations. Only static stage/reason codes and allowlisted context-field presence booleans are logged; errors, URLs, credentials, prompts, fact values and identifiers are never logged.
- Dedupe identical session/stage/reason diagnostics for 60 seconds with bounded retention (256 entries). Authorization, external unavailable notices and fail-closed behavior are unchanged.
- Add reason-path, privacy, revalidation and dedupe regression coverage. No activation or configuration changes; installation after merge requires a plugin reload, not a Gateway restart.

## 1.12.0

- Add disabled-by-default Option C SecretRef-authenticated owner-private propose/confirm tools, lifecycle/forget drafts and automatic bounded current-fact recall. Agent-interpreted consent replaces unavailable inbound/delivery hooks; local authenticated requester profiles gate WebChat writes. Forwarding/consent residual risks and unsupported Telegram writes are documented. No deployment.

Release notes for tagged versions are also generated by the release workflow.
The package version is bumped in the release commit, not in feature branches.

## 1.11.0

### Added
- Topic-triggered document search: on eligible human turns a
  deterministic German/English/Russian lexicon detects family, home, vehicle,
  finance, insurance, school, work and health topics and starts a
  `scope=documents` lookup in parallel with the `scope=all` baseline. Baseline
  order of retained entries is preserved and `documentSlots` (default 2)
  distinct documents are reserved in the merged context; baseline documents
  are never evicted, low-ranked non-document entries may be replaced.
- `topicTrigger` plugin configuration: `enabled`, `documentSlots`, `timeoutMs`,
  `disabledCategories`, `extraTerms`, `entityAliases`. Entity aliases (family
  members, school, employer) come from configuration only; the default lexicon
  contains no personal names.
- A failed or timed-out documents lookup is soft: baseline context is kept and
  the fallback is disclosed (fixed notice; unverified coverage in receipts). If
  the baseline search fails first, the pending documents request is cancelled.
- `searchUnified` accepts an optional `{ signal }` to abort a request from the
  caller.

### Changed
- Triggered turns issue one additional request (documents scope, parallel,
  bounded by the existing timeout and six-second budget). Set
  `topicTrigger.enabled: false` to restore the previous single-request
  behavior.
- `npm run check` also syntax-checks `src/entity-query.js` and the new modules.

### Unchanged
- Internal turns (heartbeat, cron, memory flush, inter-session) and chats
  outside the configured allowlists never run recall (v1.10.0 behavior).
- The adapter timeout default and the six-second turn budget.

## 1.10.0
- Skip automatic recall on heartbeat, cron and inter-session turns.
