// Audience (private/group) for memory search. Fail closed: only an explicit,
// well-formed direct/dashboard/main session, or a subagent whose host-minted
// memory audience is a current `owner-private` one, is private; everything else
// (group, channel, cron, other subagents, missing or unparseable context) is group.

export const AUDIENCES = ["private", "group"];

const INTERNAL_TRIGGERS = new Set(["heartbeat", "cron", "memory"]);
// `agent:<id>:main`, `agent:<id>:dashboard:<id>` or `agent:<id>:<channel>[:<account>]:direct:<peer>[:thread:<id>]`.
const PRIVATE_SESSION_KEY = /^agent:[^:]+:(?:main|dashboard:[^:]+|(?!(?:cron|hook|heartbeat|subagent|inter-session|inter_session|unknown|dashboard|main|direct):)(?:[a-z][a-z0-9_-]*:)+direct:[^:]+(?::thread:[^:]+)?)$/u;
// `agent:<id>:subagent:<id>`; the agent id is captured to bind the host audience.
const SUBAGENT_SESSION_KEY = /^agent:([^:]+):subagent:[^:]+$/u;
const GROUP_SEGMENT = /(?:^|[/:])(?:group|channel)(?:[/:]|$)/u;

/** True when a session key or archive path has a `group`/`channel` segment. */
export function isGroupSessionPath(path) {
  return GROUP_SEGMENT.test(String(path ?? "").toLowerCase());
}

/**
 * A subagent inherits the private audience only through the host-minted
 * `ctx.memoryAudience`. The host validates every parent hop (spawn receipts,
 * session incarnation and lifecycle) and resolves the root session; it supplies
 * `owner-private` only when that root is an owner direct chat. This adapter never
 * walks lineage itself. Absent, conversation, malformed, mismatched or stale
 * (the currency guard throws) audiences all fail closed.
 */
function inheritsPrivateAudience(ctx, agentId) {
  const audience = ctx.memoryAudience;
  if (!audience || typeof audience !== "object" || audience.kind !== "owner-private") return false;
  if (audience.agentId !== agentId || typeof ctx.assertMemoryAudienceCurrent !== "function") return false;
  try {
    ctx.assertMemoryAudienceCurrent();
  } catch {
    return false;
  }
  return true;
}

/** `private` for direct/dashboard/main sessions and their private-rooted subagents, otherwise `group`. */
export function deriveAudience(ctx) {
  if (!ctx || typeof ctx !== "object") return "group";
  if (INTERNAL_TRIGGERS.has(ctx.trigger)) return "group";
  if (ctx.chatType !== undefined && ctx.chatType !== "direct") return "group";
  const key = ctx.sessionKey;
  if (typeof key !== "string" || isGroupSessionPath(key)) return "group";
  const subagent = SUBAGENT_SESSION_KEY.exec(key);
  if (subagent) return inheritsPrivateAudience(ctx, subagent[1]) ? "private" : "group";
  return PRIVATE_SESSION_KEY.test(key) ? "private" : "group";
}

// A group audience may only receive archive rows from group/channel sessions.
function groupAllowed(item) {
  return item?.source === "archive" && isGroupSessionPath(item.path);
}

/**
 * Defence in depth for a raw service payload: whatever the service returned,
 * a group audience keeps only group/channel archive rows and group-session
 * alternate provenance. Private audiences are passed through unchanged.
 */
export function filterPayloadForAudience(payload, audience) {
  if (audience !== "group") return payload;
  const rows = Array.isArray(payload) ? payload : payload?.results;
  const kept = (Array.isArray(rows) ? rows : []).filter(groupAllowed).map((item) => {
    const safe = { ...item };
    delete safe.provenance;
    if (!Array.isArray(item.alternate_provenance)) return safe;
    return { ...safe, alternate_provenance: item.alternate_provenance.filter((entry) => isGroupSessionPath(entry?.path)) };
  });
  return Array.isArray(payload) ? kept : { ...payload, results: kept };
}
